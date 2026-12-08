#!/usr/bin/env bash
# 通知チェーンの E2E 検証（B4-3。外部送信なし）。
#
# 検証する経路（本番と同じ形。systemd は起動しない）:
#   合成の unit 名 → mirai-sf-onfailure.body.sh の本文（unit の ExecStart と同じ形で /bin/sh -c）
#     → 一時 HOME の ~/.config/mirai-sf/notify.env（0600・親 0700）から MIRAI_SF_NOTIFY_CMD
#       → notify-webhook-run.sh（ラッパー）
#         → notify.env の MIRAI_SF_NOTIFY_URL を読む
#           → notify-webhook.mjs が 127.0.0.1 のローカル HTTP サーバへ POST
#
# 確認すること:
#   - ローカル HTTP サーバが POST を 1 件受信する（method/URL/JSON の形）
#   - alerts.jsonl に 1 行残る（at/unit/result だけ）
#   - 宛先 URL（トークン相当のパス）・notify.env の他の値を出力しない
#   - notify.env が 0600 でない場合は送信せず exit 4（ローカル記録は済み）
#
# 外部へは送らない（URL は 127.0.0.1 だけ）。一時 HOME・一時ファイル・サーバプロセスは
# cleanup（EXIT trap）で必ず消す。
#
# 実行: bash scripts/ops/tests/notify-chain-e2e.test.sh
# 終了コード: 0=全件成功 / 1=失敗あり
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TEST_DIR/../../.." && pwd)"
GEN="$TEST_DIR/onfailure-execstart.mjs"
WRAPPER="$ROOT/scripts/ops/notify-webhook-run.sh"
WEBHOOK="$ROOT/scripts/ops/notify-webhook.mjs"
TMP="$(mktemp -d)"
SERVER_JS="$TMP/local-webhook-server.cjs"
REQ_LOG="$TMP/requests.jsonl"
PORT_FILE="$TMP/server.port"
SERVER_ERR="$TMP/server.err"
SERVER_PID=""
PASS=0
FAIL=0
CODE=0
OUT=""
MARKER="SYNTHETIC_NOTIFY_CHAIN_TOKEN_DO_NOT_LEAK"

cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf -- "$TMP"
}
trap cleanup EXIT

pass() { printf 'PASS: %s\n' "$*"; PASS=$((PASS + 1)); }
fail() { printf 'FAIL: %s\n' "$*"; FAIL=$((FAIL + 1)); }
check() {
  local label="$1"
  shift
  if "$@"; then pass "$label"; else fail "$label"; fi
}
assert_code() {
  if [[ "$CODE" == "$1" ]]; then return 0; fi
  printf '  終了コード: 期待 %s / 実際 %s\n  --- 出力 ---\n%s\n  ----------\n' "$1" "$CODE" "$OUT" >&2
  return 1
}
assert_out_contains() {
  if [[ "$OUT" == *"$1"* ]]; then return 0; fi
  printf '  出力に「%s」がありません\n  --- 出力 ---\n%s\n  ----------\n' "$1" "$OUT" >&2
  return 1
}
assert_out_not_contains() {
  if [[ "$OUT" != *"$1"* ]]; then return 0; fi
  printf '  出力に「%s」が出ています\n  --- 出力 ---\n%s\n  ----------\n' "$1" "$OUT" >&2
  return 1
}
request_count() {
  if [[ ! -f "$REQ_LOG" ]]; then printf '0'; return 0; fi
  wc -l <"$REQ_LOG" | tr -d ' '
}
assert_request_count() {
  local actual
  actual="$(request_count)"
  if [[ "$actual" == "$1" ]]; then return 0; fi
  printf '  受信件数: 期待 %s / 実際 %s\n' "$1" "$actual" >&2
  [[ ! -f "$REQ_LOG" ]] || sed 's/^/    /' "$REQ_LOG" >&2
  return 1
}
# 受信が 1 件で、method/URL/Content-Type/JSON（at/unit/result だけ）が期待どおりか
assert_request() { # <unit> <result>
  node -e '
    const fs = require("node:fs");
    const path = process.argv[2];
    const unit = process.argv[3];
    const result = process.argv[4];
    const lines = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean);
    if (lines.length !== 1) { console.error("  受信件数: " + lines.length); process.exit(1); }
    const received = JSON.parse(lines[0]);
    const payload = JSON.parse(received.body);
    const keys = Object.keys(payload).sort().join(",");
    const ok =
      received.method === "POST" &&
      received.url === path &&
      received.contentType === "application/json" &&
      keys === "at,result,unit" &&
      payload.unit === unit &&
      payload.result === result &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(payload.at);
    if (!ok) { console.error("  受信: " + lines[0]); process.exit(1); }
  ' "$REQ_LOG" "/hooks/$MARKER" "$1" "$2"
}
alerts_file() { printf '%s/.local/state/mirai-sf/alerts.jsonl' "$HOME_DIR"; }
assert_alert_lines() {
  local actual=0
  [[ ! -f "$(alerts_file)" ]] || actual="$(wc -l <"$(alerts_file)")"
  if [[ "$actual" -eq "$1" ]]; then return 0; fi
  printf '  alerts.jsonl の行数: 期待 %s / 実際 %s\n' "$1" "$actual" >&2
  [[ ! -f "$(alerts_file)" ]] || sed 's/^/    /' "$(alerts_file)" >&2
  return 1
}
# 最終行が {"at","unit","result"} だけの JSON で、指定の unit/result を持つこと
assert_last_alert() { # <unit> <result>
  node -e '
    const fs = require("node:fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
    const j = JSON.parse(lines[lines.length - 1]);
    const keys = Object.keys(j).sort().join(",");
    const ok = keys === "at,result,unit" && j.unit === process.argv[2] && j.result === process.argv[3] &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(j.at);
    if (!ok) { console.error("  最終行: " + lines[lines.length - 1]); process.exit(1); }
  ' "$(alerts_file)" "$1" "$2"
}

BODY="$(node "$GEN" --body)"
# env -i で本文を実行するため、node の位置を PATH に含める（ラッパーが node を解決する）
NODE_BIN="$(command -v node || true)"
NODE_DIR=""
[[ -z "$NODE_BIN" ]] || NODE_DIR="$(dirname "$NODE_BIN")"
TEST_PATH="${NODE_DIR:+$NODE_DIR:}/usr/local/bin:/usr/bin:/bin"

setup_case() { # <name>
  CASE="$TMP/$1"
  HOME_DIR="$CASE/home"
  mkdir -p "$HOME_DIR"
  chmod 700 "$HOME_DIR" # 本文の HOME 検査（本人所有・group/other 書込みなし）を通す
}
write_notify_env() { # <url> [mode] [cmd]
  local mode="${2:-600}"
  local cmd="${3:-$WRAPPER}"
  mkdir -p "$HOME_DIR/.config/mirai-sf"
  chmod 700 "$HOME_DIR/.config" "$HOME_DIR/.config/mirai-sf"
  {
    printf '# 作り物の設定（実在の宛先・秘密は含まない）\n'
    printf 'MIRAI_SF_NOTIFY_CMD=%s\n' "$cmd"
    printf 'MIRAI_SF_NOTIFY_URL=%s\n' "$1"
    printf 'MIRAI_SF_NOTIFY_TOKEN=%s\n' "$MARKER"
  } >"$HOME_DIR/.config/mirai-sf/notify.env"
  chmod "$mode" "$HOME_DIR/.config/mirai-sf/notify.env"
}
# unit の ExecStart と同じ形（/bin/sh -c <本文> mirai-sf-onfailure <unit>）で実行する
run_notify() { # <unit 名> [MONITOR_SERVICE_RESULT]
  OUT="$(
    env -i PATH="$TEST_PATH" HOME="$HOME_DIR" \
      ${2+MONITOR_SERVICE_RESULT="$2"} \
      /bin/sh -c "$BODY" mirai-sf-onfailure "$1" 2>&1
  )"
  CODE=$?
}

start_server() {
  : >"$REQ_LOG"
  node "$SERVER_JS" "$REQ_LOG" "$PORT_FILE" 2>"$SERVER_ERR" &
  SERVER_PID=$!
  local i
  for ((i = 0; i < 100; i++)); do
    if [[ -s "$PORT_FILE" ]]; then return 0; fi
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then return 1; fi
    sleep 0.1
  done
  return 1
}
stop_server() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  SERVER_PID=""
}

cat >"$SERVER_JS" <<'EOS'
'use strict';
// テスト専用のローカル webhook 受信サーバ（127.0.0.1:0）。POST を 1 行 1 件で記録して 200 を返す。
const { appendFileSync, writeFileSync } = require('node:fs');
const http = require('node:http');

const requestLog = process.argv[2];
const portFile = process.argv[3];
if (!requestLog || !portFile) {
  console.error('usage: local-webhook-server.cjs <request-log> <port-file>');
  process.exit(2);
}

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on('error', () => {});
  response.on('error', () => {});
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    appendFileSync(
      requestLog,
      JSON.stringify({
        method: request.method || '',
        url: request.url || '',
        contentType: String(request.headers['content-type'] || ''),
        body: Buffer.concat(chunks).toString('utf8'),
      }) + '\n',
    );
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"ok":true}');
  });
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync(portFile, String(server.address().port), { mode: 0o600 });
});
EOS

printf '== 静的検査 ==\n'
if bash -n "${BASH_SOURCE[0]}"; then pass "bash -n テストスクリプト"; else fail "bash -n テストスクリプト"; fi
if printf '%s\n' "$BODY" | /bin/sh -n; then pass "/bin/sh -n 通知本文"; else fail "/bin/sh -n 通知本文"; fi
if node --check "$SERVER_JS"; then pass "node --check ローカル webhook サーバ"; else fail "node --check ローカル webhook サーバ"; fi
if [[ -x "$WRAPPER" && -f "$WEBHOOK" ]]; then
  pass "通知ラッパーと webhook スクリプトが実行可能な位置にある"
else
  fail "通知ラッパー（$WRAPPER）または webhook スクリプトが無い"
fi
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -x "${BASH_SOURCE[0]}"; then pass "shellcheck テストスクリプト"; else fail "shellcheck テストスクリプト"; fi
elif [[ "${CI:-}" == true ]]; then
  fail "shellcheck が見つかりません（CI=true では必須）"
else
  printf 'SKIP: shellcheck が無いため構文検査のみ（ローカルのみ許容。CI=true では FAIL）\n'
fi

if [[ -z "$NODE_BIN" ]]; then
  fail "node が見つからないため E2E を実行できません"
  printf '\n結果: PASS %d / FAIL %d\n' "$PASS" "$FAIL"
  exit 1
fi

printf '\n== ローカル HTTP サーバの起動（127.0.0.1 のエフェメラルポート） ==\n'
if start_server; then
  pass "ローカル HTTP サーバを起動した"
else
  fail "ローカル HTTP サーバを起動できません（$(tail -n 3 "$SERVER_ERR" 2>/dev/null)）"
fi
PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
if [[ -z "$PORT" ]]; then
  fail "ローカル HTTP サーバのポートを取得できません"
  printf '\n結果: PASS %d / FAIL %d\n' "$PASS" "$FAIL"
  exit 1
fi

printf '\n== E1. 本文→ラッパー→webhook の順に送信し、POST とローカル記録を確認する ==\n'
setup_case chain_ok
write_notify_env "http://127.0.0.1:$PORT/hooks/$MARKER" 600 "$WRAPPER"
: >"$REQ_LOG"
run_notify mirai-sf-chain-e2e.service exit-code
check "E1-1 終了コード 0（外部送信 OK）" assert_code 0
check "E1-2 journal 用に外部送信 OK を出す" assert_out_contains "外部送信 OK"
check "E1-3 ローカル HTTP サーバが POST を 1 件受信する" assert_request_count 1
check "E1-4 POST の URL・Content-Type・JSON（at/unit/result）が正しい" assert_request mirai-sf-chain-e2e.service exit-code
check "E1-5 alerts.jsonl に 1 行残る" assert_alert_lines 1
check "E1-6 記録は at/unit/result だけ" assert_last_alert mirai-sf-chain-e2e.service exit-code
check "E1-7 URL のパス（トークン相当）を出力しない" assert_out_not_contains "$MARKER"
check "E1-8 notify.env の他の値（トークン相当）を出力しない" assert_out_not_contains "MIRAI_SF_NOTIFY_TOKEN"

printf '\n== E2. notify.env が 0600 でない場合は送信しない（exit 4・ローカル記録は済み） ==\n'
setup_case chain_perm
write_notify_env "http://127.0.0.1:$PORT/hooks/$MARKER" 644 "$WRAPPER"
: >"$REQ_LOG"
run_notify mirai-sf-chain-e2e-denied.service exit-code
check "E2-1 終了コード 4" assert_code 4
check "E2-2 権限不正（group/other に開いている）を出す" assert_out_contains "group/other に開いている"
check "E2-3 送信しない（受信 0 件）" assert_request_count 0
check "E2-4 ローカル記録は 1 行（記録は済み）" assert_alert_lines 1
check "E2-5 記録は失敗した unit のまま" assert_last_alert mirai-sf-chain-e2e-denied.service exit-code

printf '\n== 後片付け ==\n'
STOPPED_PID="$SERVER_PID"
stop_server
if [[ -z "$STOPPED_PID" ]] || ! kill -0 "$STOPPED_PID" 2>/dev/null; then
  pass "ローカル HTTP サーバを停止した（残したプロセスなし）"
else
  fail "ローカル HTTP サーバが残っている（pid=$STOPPED_PID）"
fi

printf '\n結果: PASS %d / FAIL %d\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]

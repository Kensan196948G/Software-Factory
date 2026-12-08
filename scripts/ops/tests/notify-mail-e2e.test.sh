#!/usr/bin/env bash
# メール通知の E2E 検証（B6-3。外部送信なし）。
#
# 検証する経路（本番と同じ送信スクリプト。systemd は起動しない）:
#   notify-mail.mjs（MIRAI_SF_SMTP_* の設定）
#     → 127.0.0.1 のローカル SMTP 擬似サーバ（scripts/ops/tests/smtp-sink.mjs）
#       → 受信した DATA 本文を JSONL に保存
#
# 確認すること:
#   - MIRAI_SF_SMTP_REQUIRE_TLS=0（平文テスト用の明示的な opt-out）で exit 0・1 通受信
#   - 件名・本文（MIME をデコード後）が unit/result/at だけ（buildMessage の出力と一致）
#   - 出力に宛先・SMTP ホスト・秘密を出さない
#   - MIRAI_SF_SMTP_REQUIRE_TLS=1（本番の既定）では、STARTTLS を広告しないサーバへ平文送信しない（exit 1）
#   - 後片付けで SMTP 擬似サーバを確実に停止する
#
# 外部ネットワークへは接続しない（127.0.0.1 のエフェメラルポートだけ）。
#
# 実行: bash scripts/ops/tests/notify-mail-e2e.test.sh
# 終了コード: 0=全件成功 / 1=失敗あり
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TEST_DIR/../../.." && pwd)"
SINK="$ROOT/scripts/ops/tests/smtp-sink.mjs"
MAIL="$ROOT/scripts/ops/notify-mail.mjs"
TMP="$(mktemp -d)"
CHECK="$TMP/check-mail.mjs"
MESSAGES="$TMP/messages.jsonl"
PORT_FILE="$TMP/smtp.port"
SINK_OUT="$TMP/sink.out"
SINK_ERR="$TMP/sink.err"
SINK_PID=""
PASS=0
FAIL=0
CODE=0
OUT=""
PORT=""

UNIT="mirai-sf-mail-e2e.service"
RESULT="exit-code"
AT="2026-12-09T00:00:00Z"
TO="ops-e2e@example.com"
FROM="mirai-sf@example.com"

cleanup() {
  stop_sink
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
message_count() {
  if [[ ! -f "$MESSAGES" ]]; then printf '0'; return 0; fi
  wc -l <"$MESSAGES" | tr -d ' '
}
assert_message_count() {
  local actual
  actual="$(message_count)"
  if [[ "$actual" == "$1" ]]; then return 0; fi
  printf '  受信件数: 期待 %s / 実際 %s\n' "$1" "$actual" >&2
  [[ ! -f "$MESSAGES" ]] || sed 's/^/    /' "$MESSAGES" >&2
  return 1
}
# 受信 1 通の封筒・件名・本文（MIME デコード後）が期待どおりか
assert_message_content() {
  node "$CHECK" "$MAIL" "$MESSAGES" "$UNIT" "$RESULT" "$AT" "$FROM" "$TO"
}

start_sink() {
  : >"$MESSAGES"
  node "$SINK" "$PORT_FILE" "$MESSAGES" >"$SINK_OUT" 2>"$SINK_ERR" &
  SINK_PID=$!
  local i
  for ((i = 0; i < 100; i++)); do
    if [[ -s "$PORT_FILE" ]]; then return 0; fi
    if ! kill -0 "$SINK_PID" 2>/dev/null; then return 1; fi
    sleep 0.1
  done
  return 1
}
stop_sink() {
  if [[ -n "$SINK_PID" ]] && kill -0 "$SINK_PID" 2>/dev/null; then
    kill "$SINK_PID" 2>/dev/null || true
    wait "$SINK_PID" 2>/dev/null || true
  fi
  SINK_PID=""
}
# notify-mail.mjs を「テスト用の明示的な設定」で実行する。第 1 引数は STARTTLS を強制するか。
run_mail() { # <require_tls>
  OUT="$(
    env -i \
      MIRAI_SF_NOTIFY_MAIL_TO="$TO" \
      MIRAI_SF_NOTIFY_MAIL_FROM="$FROM" \
      MIRAI_SF_SMTP_HOST=127.0.0.1 \
      MIRAI_SF_SMTP_PORT="$PORT" \
      MIRAI_SF_SMTP_SECURE=false \
      MIRAI_SF_SMTP_REQUIRE_TLS="$1" \
      "$NODE_BIN" "$MAIL" "$UNIT" "$RESULT" "$AT" 2>&1
  )"
  CODE=$?
}

cat >"$CHECK" <<'EOS'
// テスト専用: 受信した 1 通の封筒・件名・本文を検証する（依存なし）。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [mailScriptPath, messagesFile, unit, result, at, from, to] = process.argv.slice(2);
const { buildMessage } = await import(pathToFileURL(mailScriptPath).href);

const lines = readFileSync(messagesFile, 'utf8').trim().split('\n').filter(Boolean);
if (lines.length !== 1) {
  console.error(`  受信件数: ${lines.length}`);
  process.exit(1);
}
const record = JSON.parse(lines[0]);
if (record.from !== from) {
  console.error(`  from が不一致: ${JSON.stringify(record.from)}`);
  process.exit(1);
}
if (!Array.isArray(record.to) || record.to.length !== 1 || record.to[0] !== to) {
  console.error(`  to が不一致: ${JSON.stringify(record.to)}`);
  process.exit(1);
}

const raw = String(record.data ?? '');
const separator = raw.indexOf('\r\n\r\n');
if (separator < 0) {
  console.error('  ヘッダと本文の区切りがありません');
  process.exit(1);
}
const headerText = raw.slice(0, separator);
const bodyRaw = raw.slice(separator + 4);

const headers = {};
let lastName = null;
for (const line of headerText.split('\r\n')) {
  if (/^[ \t]/.test(line) && lastName !== null) {
    headers[lastName] += ` ${line.trim()}`;
    continue;
  }
  const colon = line.indexOf(':');
  if (colon < 0) continue;
  lastName = line.slice(0, colon).trim().toLowerCase();
  headers[lastName] = line.slice(colon + 1).trim();
}

function decodeEncodedWords(value) {
  // 隣接する encoded-word の間の空白（ヘッダ折り返し）は RFC 2047 で無視する
  const joined = value.replace(/(\?=)[ \t]+(=\?UTF-8\?)/gi, '$1$2');
  return joined.replace(/=\?UTF-8\?([BQ])\?([^?]*)\?=/gi, (_, kind, text) => {
    if (kind.toUpperCase() === 'B') return Buffer.from(text, 'base64').toString('utf8');
    // Q エンコード: "_" は空白、"=" の後ろ 2 桁は 16 進バイト
    const bytes = [];
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === '_') {
        bytes.push(0x20);
        continue;
      }
      if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(index + 1, index + 3))) {
        bytes.push(parseInt(text.slice(index + 1, index + 3), 16));
        index += 2;
        continue;
      }
      bytes.push(...Buffer.from(char, 'utf8'));
    }
    return Buffer.from(bytes).toString('utf8');
  });
}

function decodeQuotedPrintable(text) {
  const joined = text.replace(/=\r\n/g, '');
  const bytes = [];
  for (let index = 0; index < joined.length; index += 1) {
    const char = joined[index];
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(joined.slice(index + 1, index + 3))) {
      bytes.push(parseInt(joined.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(...Buffer.from(char, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeBody(rawHeaders, rawBody) {
  const encoding = String(rawHeaders['content-transfer-encoding'] ?? '').toLowerCase();
  if (encoding === 'base64') return Buffer.from(rawBody.replace(/\r\n/g, ''), 'base64').toString('utf8');
  if (encoding === 'quoted-printable') return decodeQuotedPrintable(rawBody);
  return rawBody;
}

const expected = buildMessage({ unit, result, at });
const subject = decodeEncodedWords(String(headers.subject ?? ''));
if (subject !== expected.subject) {
  console.error(`  件名が不一致: ${JSON.stringify(subject)}`);
  process.exit(1);
}
const body = decodeBody(headers, bodyRaw).replace(/\r\n/g, '\n').replace(/\n$/, '');
if (body !== expected.text) {
  console.error(`  本文が不一致:\n${body}`);
  process.exit(1);
}
EOS

printf '== 静的検査 ==\n'
if bash -n "${BASH_SOURCE[0]}"; then pass "bash -n テストスクリプト"; else fail "bash -n テストスクリプト"; fi
if node --check "$SINK"; then pass "node --check SMTP 擬似サーバ"; else fail "node --check SMTP 擬似サーバ"; fi
if node --check "$CHECK"; then pass "node --check 受信メッセージの検査"; else fail "node --check 受信メッセージの検査"; fi
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -x "${BASH_SOURCE[0]}"; then pass "shellcheck テストスクリプト"; else fail "shellcheck テストスクリプト"; fi
elif [[ "${CI:-}" == true ]]; then
  fail "shellcheck が見つかりません（CI=true では必須）"
else
  printf 'SKIP: shellcheck が無いため構文検査のみ（ローカルのみ許容。CI=true では FAIL）\n'
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  fail "node が見つからないため E2E を実行できません"
  printf '\n結果: PASS %d / FAIL %d\n' "$PASS" "$FAIL"
  exit 1
fi

printf '\n== SMTP 擬似サーバの起動（127.0.0.1 のエフェメラルポート） ==\n'
if start_sink; then
  pass "SMTP 擬似サーバを起動した"
else
  fail "SMTP 擬似サーバを起動できません（$(tail -n 3 "$SINK_ERR" 2>/dev/null)）"
fi
PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
if [[ -z "$PORT" ]]; then
  fail "SMTP 擬似サーバのポートを取得できません"
  printf '\n結果: PASS %d / FAIL %d\n' "$PASS" "$FAIL"
  exit 1
fi

printf '\n== E1. REQUIRE_TLS=0（平文テスト用の opt-out）で送信し、1 通受信する ==\n'
run_mail 0
check "E1-1 終了コード 0（送信 OK）" assert_code 0
check "E1-2 送信 OK を表示する" assert_out_contains "送信 OK"
check "E1-3 1 通受信する" assert_message_count 1
check "E1-4 封筒（from/to）・件名・本文が unit/result/at だけ" assert_message_content
check "E1-5 出力に宛先を出さない" assert_out_not_contains "$TO"
check "E1-6 出力に SMTP ホストを出さない" assert_out_not_contains "127.0.0.1"
check "E1-7 出力に秘密（パスワード等）を出さない" assert_out_not_contains "SYNTHETIC"
if [[ ! -s "$SINK_ERR" ]]; then pass "SMTP 擬似サーバはエラーを出していない"; else fail "SMTP 擬似サーバがエラーを出した: $(tail -n 2 "$SINK_ERR")"; fi

printf '\n== E2. REQUIRE_TLS=1（本番の既定）では STARTTLS の無いサーバへ平文送信しない ==\n'
run_mail 1
check "E2-1 終了コード 1（送信失敗）" assert_code 1
check "E2-2 送信失敗を表示する" assert_out_contains "送信に失敗"
check "E2-3 受信は増えない（1 通のまま）" assert_message_count 1
check "E2-4 出力に宛先を出さない" assert_out_not_contains "$TO"
check "E2-5 出力に SMTP ホストを出さない" assert_out_not_contains "127.0.0.1"

printf '\n== 後片付け ==\n'
STOPPED_PID="$SINK_PID"
stop_sink
if [[ -z "$STOPPED_PID" ]] || ! kill -0 "$STOPPED_PID" 2>/dev/null; then
  pass "SMTP 擬似サーバを停止した（残したプロセスなし）"
else
  fail "SMTP 擬似サーバが残っている（pid=$STOPPED_PID）"
fi

printf '\n結果: PASS %d / FAIL %d\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]

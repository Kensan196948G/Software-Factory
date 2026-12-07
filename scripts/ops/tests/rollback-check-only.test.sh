#!/usr/bin/env bash
# rollback.sh / prod-rollback.sh の --check-only（切戻し readiness 検査）の単体テスト。
# 実サービス・実 DB・実リリース・systemd には触らない。一時 HOME に fake の releases/ を作り、
# 成功・失敗の各経路と「検査が何も変更しない」ことを検証する。
# --check-only は node / systemctl / 設定ファイル / 再起動フックを使わない（偽コマンドで検証）。
#
# 実行: bash scripts/ops/tests/rollback-check-only.test.sh
# 終了コード: 0=全件成功 / 1=失敗あり
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TEST_DIR/../../.." && pwd)"
ROLLBACK="$ROOT/scripts/ops/rollback.sh"
PROD_ROLLBACK="$ROOT/scripts/ops/prod-rollback.sh"
TMP="$(mktemp -d)"
FAKE_BIN="$TMP/bin"
COMMANDS_LOG="$TMP/commands.log"
PASS=0
FAIL=0

OLD="$(printf '1%.0s' {1..40})"
NEW="$(printf '2%.0s' {1..40})"
OTHER="$(printf '3%.0s' {1..40})"
AMB_A="2222222$(printf '%033d' 0)"
AMB_B="2222222$(printf '%033d' 1)"

cleanup() { rm -rf -- "$TMP"; }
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

# --- 偽コマンド（--check-only から呼ばれないことの検証用） ---
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/node" <<SH
#!/usr/bin/env bash
printf 'node %s\n' "\$*" >>"$COMMANDS_LOG"
if [[ "\${1:-}" == "-p" ]]; then printf '22\n'; fi
exit 0
SH
cat >"$FAKE_BIN/systemctl" <<SH
#!/usr/bin/env bash
printf 'systemctl %s\n' "\$*" >>"$COMMANDS_LOG"
exit 0
SH
chmod +x "$FAKE_BIN/node" "$FAKE_BIN/systemctl"

# --- fake リリース ---
HOME_DIR=""
new_home() { HOME_DIR="$(mktemp -d "$TMP/home.XXXXXX")"; }
staging_base() { printf '%s/.local/share/mirai-sf' "$HOME_DIR"; }
prod_base() { printf '%s/.local/share/mirai-sf-prod' "$HOME_DIR"; }

make_release() { # <base> <sha> [full|no-complete|no-env|bad-env|no-node-modules|no-server]
  local base="$1" sha="$2" variant="${3:-full}"
  local rel="$base/releases/$sha"
  mkdir -p "$rel/node_modules" "$rel/dist/api"
  printf 'COMMIT_SHA=%s\n' "$sha" >"$rel/release.env"
  date -u +%Y-%m-%dT%H:%M:%SZ >"$rel/.release-complete"
  printf '// built\n' >"$rel/dist/api/server.js"
  case "$variant" in
    no-complete) rm -f "$rel/.release-complete" ;;
    no-env) rm -f "$rel/release.env" ;;
    bad-env) printf 'COMMIT_SHA=%s\n' "$OTHER" >"$rel/release.env" ;;
    no-node-modules) rm -rf "$rel/node_modules" ;;
    no-server) rm -f "$rel/dist/api/server.js" ;;
    full) : ;;
    *)
      printf '未知の variant: %s\n' "$variant" >&2
      return 2
      ;;
  esac
}
set_current() { # <sha>（staging の current を相対 symlink で作る）
  local base
  base="$(staging_base)"
  mkdir -p "$base"
  ln -sfn "releases/$1" "$base/current"
}

OUT=""
CODE=0
run_rollback() {
  local script="$1"
  shift
  OUT="$(HOME="$HOME_DIR" PATH="$FAKE_BIN:$PATH" bash "$script" "$@" 2>&1)"
  CODE=$?
}
assert_current_unchanged() {
  local expected="$1" actual
  actual="$(readlink "$(staging_base)/current" 2>/dev/null || true)"
  if [[ "$actual" == "$expected" ]]; then return 0; fi
  printf '  current: 期待 %s / 実際 %s\n' "$expected" "${actual:-（なし）}" >&2
  return 1
}
assert_no_lock() {
  local lock
  lock="$(staging_base)/.ops.lock"
  if [[ ! -e "$lock" ]]; then return 0; fi
  printf '  %s が作られています（検査はロックを取らない）\n' "$lock" >&2
  return 1
}
assert_no_external_command() {
  if [[ ! -s "$COMMANDS_LOG" ]]; then return 0; fi
  printf '  外部コマンドが呼ばれました:\n' >&2
  sed 's/^/    /' "$COMMANDS_LOG" >&2
  return 1
}

printf '== C1. 揃ったリリースは --check-only で成功し、current も変えない ==\n'
new_home
make_release "$(staging_base)" "$OLD"
make_release "$(staging_base)" "$NEW"
set_current "$OLD"
run_rollback "$ROLLBACK" --check-only "$NEW"
check "C1 終了コード 0" assert_code 0
check "C1 切戻し可能を表示" assert_out_contains "[check] 切戻し可能: $NEW"
check "C1 .release-complete を確認" assert_out_contains "[check] OK: .release-complete"
check "C1 release.env を確認" assert_out_contains "[check] OK: release.env"
check "C1 node_modules を確認" assert_out_contains "[check] OK: node_modules"
check "C1 dist/api/server.js を確認" assert_out_contains "[check] OK: dist/api/server.js"
check "C1 current は変わらない" assert_current_unchanged "releases/$OLD"
check "C1 node / systemctl を呼ばない" assert_no_external_command
check "C1 ロックを取らない" assert_no_lock

printf '\n== C2. SHA の短縮指定（7 桁）でも 1 件に特定できれば成功 ==\n'
new_home
make_release "$(staging_base)" "$NEW"
run_rollback "$ROLLBACK" --check-only "${NEW:0:7}"
check "C2 終了コード 0" assert_code 0
check "C2 完全 SHA を表示" assert_out_contains "切戻し可能: $NEW"

printf '\n== C3. node_modules が無ければ失敗（何も変更しない） ==\n'
new_home
make_release "$(staging_base)" "$NEW" no-node-modules
run_rollback "$ROLLBACK" --check-only "$NEW"
check "C3 終了コード 1" assert_code 1
check "C3 NG を表示" assert_out_contains "[check] NG: node_modules がありません"
check "C3 切戻し不可を表示" assert_out_contains "[check] 切戻し不可: $NEW"
check "C3 ロックを取らない" assert_no_lock

printf '\n== C4. dist/api/server.js が無ければ失敗 ==\n'
new_home
make_release "$(staging_base)" "$NEW" no-server
run_rollback "$ROLLBACK" --check-only "$NEW"
check "C4 終了コード 1" assert_code 1
check "C4 NG を表示" assert_out_contains "[check] NG: dist/api/server.js がありません"

printf '\n== C5. release.env が無ければ失敗 ==\n'
new_home
make_release "$(staging_base)" "$NEW" no-env
run_rollback "$ROLLBACK" --check-only "$NEW"
check "C5 終了コード 1" assert_code 1
check "C5 NG を表示" assert_out_contains "[check] NG: release.env がありません"

printf '\n== C6. release.env の COMMIT_SHA がリリース名と不一致なら失敗 ==\n'
new_home
make_release "$(staging_base)" "$NEW" bad-env
run_rollback "$ROLLBACK" --check-only "$NEW"
check "C6 終了コード 1" assert_code 1
check "C6 不一致を表示" assert_out_contains "一致しません"

printf '\n== C7. .release-complete が無ければ失敗（展開未完了） ==\n'
new_home
make_release "$(staging_base)" "$NEW" no-complete
run_rollback "$ROLLBACK" --check-only "$NEW"
check "C7 終了コード 1" assert_code 1
check "C7 NG を表示" assert_out_contains "[check] NG: .release-complete がありません"

printf '\n== C8. releases/ に無い SHA は失敗 ==\n'
new_home
run_rollback "$ROLLBACK" --check-only "$NEW"
check "C8 終了コード 1" assert_code 1
check "C8 特定できないと表示" assert_out_contains "リリースを1つに特定できません"

printf '\n== C9. 同じ接頭辞のリリースが複数あれば失敗（曖昧） ==\n'
new_home
make_release "$(staging_base)" "$AMB_A"
make_release "$(staging_base)" "$AMB_B"
run_rollback "$ROLLBACK" --check-only "2222222"
check "C9 終了コード 1" assert_code 1
check "C9 候補 2 件を表示" assert_out_contains "候補 2 件"

printf '\n== C10. prod-rollback.sh も本番ホーム（mirai-sf-prod）を検査する ==\n'
new_home
make_release "$(prod_base)" "$NEW"
run_rollback "$PROD_ROLLBACK" --check-only "$NEW"
check "C10 終了コード 0" assert_code 0
check "C10 本番ホームを表示" assert_out_contains "$HOME_DIR/.local/share/mirai-sf-prod/releases/$NEW"
check "C10 切戻し可能を表示" assert_out_contains "切戻し可能: $NEW"

printf '\n== C11. 既存の --dry-run は従来どおり動く（後方互換） ==\n'
new_home
make_release "$(staging_base)" "$OLD"
make_release "$(staging_base)" "$NEW"
set_current "$OLD"
run_rollback "$ROLLBACK" --dry-run "${NEW:0:7}"
check "C11 終了コード 0" assert_code 0
check "C11 current → 切戻し先を表示" assert_out_contains "[dry-run] current: $OLD → $NEW"
check "C11 current は変わらない" assert_current_unchanged "releases/$OLD"

printf '\n== C12. 引数エラー（使い方・同時指定）は失敗 ==\n'
new_home
run_rollback "$ROLLBACK"
check "C12 SHA 無しは終了コード 1" assert_code 1
check "C12 使い方を表示" assert_out_contains "使い方: rollback.sh"
run_rollback "$ROLLBACK" --check-only --dry-run "$NEW"
check "C12 同時指定は終了コード 1" assert_code 1
check "C12 同時指定を拒否" assert_out_contains "同時に指定できません"

printf '\n== 結果: PASS %d / FAIL %d ==\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]

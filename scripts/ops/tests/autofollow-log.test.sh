#!/usr/bin/env bash
# autofollow の失敗ログ整形（scripts/ops/lib/autofollow-log.sh）の単体テスト。
# 対象は純粋関数（ラベル・伏字・固定分類行の抽出）だけで、実サービス・実 DB・git・systemd には触れない。
# 実ファイルを使うのは読み取り（fixture）だけ。
#
# 実行: bash scripts/ops/tests/autofollow-log.test.sh
# 終了コード: 0=全件成功 / 1=失敗あり
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TEST_DIR/../../.." && pwd)"
LIB="$ROOT/scripts/ops/lib/autofollow-log.sh"
TMP="$(mktemp -d)"
# 伏字テスト用の作り物。ソースに秘密らしい文字列を残さないため、実行時に組み立てる。
DB_URL_FIXTURE="postgresql$(printf '://user:pass@db.example.com:5432/mirai?sslmode=require')"
DB_SHORT_FIXTURE="postgres$(printf '://u:p@h/db')"
GH_TOKEN_FIXTURE="ghp_$(printf 'abcdefghijklmnopqrstuvwxyz012345')"

PASS=0
FAIL=0

cleanup() { rm -rf -- "$TMP"; }
trap cleanup EXIT

pass() { printf 'PASS: %s\n' "$*"; PASS=$((PASS + 1)); }
fail() { printf 'FAIL: %s\n' "$*"; FAIL=$((FAIL + 1)); }
check() {
  local label="$1"
  shift
  if "$@"; then pass "$label"; else fail "$label"; fi
}
assert_eq() {
  if [[ "$1" == "$2" ]]; then return 0; fi
  printf '  期待: %s\n  実際: %s\n' "$2" "$1" >&2
  return 1
}
assert_contains() {
  if [[ "$1" == *"$2"* ]]; then return 0; fi
  printf '  出力に「%s」がありません: %s\n' "$2" "$1" >&2
  return 1
}
assert_not_contains() {
  if [[ "$1" != *"$2"* ]]; then return 0; fi
  printf '  出力に「%s」が出ています（漏えい）: %s\n' "$2" "$1" >&2
  return 1
}

# 関数の出力（複数行）を改行区切りでそのまま扱う
sanitize() { autofollow_sanitize_line "$1"; }

# shellcheck source=scripts/ops/lib/autofollow-log.sh
. "$LIB"

printf '== 静的検査 ==\n'
if bash -n "$LIB"; then pass "bash -n autofollow-log.sh"; else fail "bash -n autofollow-log.sh"; fi
if bash -n "${BASH_SOURCE[0]}"; then pass "bash -n テストスクリプト"; else fail "bash -n テストスクリプト"; fi
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -x "$LIB"; then pass "shellcheck autofollow-log.sh"; else fail "shellcheck autofollow-log.sh"; fi
  if shellcheck -x "${BASH_SOURCE[0]}"; then pass "shellcheck テストスクリプト"; else fail "shellcheck テストスクリプト"; fi
elif [[ "${CI:-}" == true ]]; then
  fail "shellcheck が見つかりません（CI=true では必須）"
else
  printf 'SKIP: shellcheck が無いため構文検査のみ（ローカルのみ許容。CI=true では FAIL）\n'
fi

printf '\n== 1. 失敗段階のラベル ==\n'
check "fetch のラベル" assert_contains "$(autofollow_stage_label fetch)" "取得"
check "target のラベル" assert_contains "$(autofollow_stage_label target)" "commit"
check "health のラベル" assert_contains "$(autofollow_stage_label health)" "/healthz"
check "ci-gate のラベル" assert_contains "$(autofollow_stage_label ci-gate)" "CI ゲート"
check "release のラベル" assert_contains "$(autofollow_stage_label release)" "release.sh"
check "release-migration のラベル" assert_contains "$(autofollow_stage_label release-migration)" "migration"
check "post-deploy-health のラベル" assert_contains "$(autofollow_stage_label post-deploy-health)" "配備後"
check "rollback のラベル" assert_contains "$(autofollow_stage_label rollback)" "rollback"
check "unexpected のラベル" assert_contains "$(autofollow_stage_label unexpected)" "予期しない"
check "未知の段階は「その他」" assert_eq "$(autofollow_stage_label unknown-stage)" "その他"
check "空の段階は「その他」" assert_eq "$(autofollow_stage_label '')" "その他"

printf '\n== 2. 秘密・URL・メールの伏字 ==\n'
out="$(sanitize "接続: $DB_URL_FIXTURE")"
check "URL は丸ごと [URL]" assert_contains "$out" "[URL]"
check "URL の資格情報を出さない" assert_not_contains "$out" "user:pass"
check "URL のホストを出さない" assert_not_contains "$out" "db.example.com"
check "URL のスキームを出さない" assert_not_contains "$out" "postgresql"

out="$(sanitize 'healthz http://127.0.0.1:8782/healthz が失敗')"
check "healthz の URL も [URL]" assert_contains "$out" "[URL]"
check "healthz の URL を出さない" assert_not_contains "$out" "127.0.0.1"

out="$(sanitize "DATABASE_URL=$DB_SHORT_FIXTURE")"
check "DATABASE_URL はキー名を残して伏字" assert_contains "$out" "DATABASE_URL=[redacted]"
check "DATABASE_URL の値を出さない" assert_not_contains "$out" "u:p@h"

out="$(sanitize 'PGPASSWORD=supersecret PASSWD=abc123')"
check "PGPASSWORD を伏字" assert_not_contains "$out" "supersecret"
check "PASSWD を伏字" assert_not_contains "$out" "abc123"

out="$(sanitize 'TOKEN=tok_abcdef123456')"
check "TOKEN を伏字" assert_contains "$out" "TOKEN=[redacted]"
check "TOKEN の値を出さない" assert_not_contains "$out" "tok_abcdef"

out="$(sanitize '連絡先 someone@example.com まで')"
check "メールを [email]" assert_contains "$out" "[email]"
check "メールのローカル部を出さない" assert_not_contains "$out" "someone@"

out="$(sanitize 'Authorization: Bearer abcdef1234567890')"
check "Bearer トークンを [token]" assert_contains "$out" "Bearer [token]"
check "Bearer の値を出さない" assert_not_contains "$out" "abcdef1234567890"

out="$(sanitize "token $GH_TOKEN_FIXTURE end")"
check "ghp_ トークンを [token]" assert_contains "$out" "[token]"
check "ghp_ の値を出さない" assert_not_contains "$out" "ghp_"

out="$(sanitize 'リリース完了: 0123456789abcdef0123456789abcdef01234567')"
check "通常の行は変えない（commit は残す）" assert_eq "$out" "リリース完了: 0123456789abcdef0123456789abcdef01234567"

out="$(sanitize "$(printf 'a\rb\001c')")"
check "制御文字を落とす" assert_eq "$out" "abc"

long="$(printf 'x%.0s' {1..1000})"
out="$(sanitize "$long")"
check "長すぎる行は 300 文字に切る" assert_eq "${#out}" "300"

printf '\n== 3. release ログの固定分類行の抽出 ==\n'
cat >"$TMP/log.txt" <<EOF
展開: 0123456789abcdef0123456789abcdef01234567
ビルド完了
npm warn deprecated foo
リリース失敗: 0123456789abcdef0123456789abcdef01234567
  DATABASE_URL=$DB_SHORT_FIXTURE
連絡先 a@b.example
healthz が一致しません（status=ok）
current を切替: 0123456789abcdef0123456789abcdef01234567
EOF
out="$(autofollow_release_diagnostic_lines "$TMP/log.txt")"
check "リリース失敗の行を出す" assert_contains "$out" "リリース失敗"
check "healthz の行を出す" assert_contains "$out" "healthz が一致しません"
check "分類外の行は出さない（npm warn）" assert_not_contains "$out" "npm warn"
check "分類外の行は出さない（ビルド完了）" assert_not_contains "$out" "ビルド完了"
check "解決済み選択の行数" assert_eq "$(printf '%s\n' "$out" | wc -l)" "2"

printf '失敗: DATABASE_URL=%s 連絡先 a@b.example\n' "$DB_SHORT_FIXTURE" >"$TMP/secret.txt"
out="$(autofollow_release_diagnostic_lines "$TMP/secret.txt")"
check "選択行の秘密も伏字（DB URL）" assert_not_contains "$out" "u:p@h"
check "選択行の秘密も伏字（メール）" assert_not_contains "$out" "a@b.example"
check "選択行の伏字マーカー" assert_contains "$out" "[redacted]"

for i in $(seq 1 20); do printf '失敗 line %s\n' "$i"; done >"$TMP/many.txt"
out="$(autofollow_release_diagnostic_lines "$TMP/many.txt")"
check "既定の最大行数は 8" assert_eq "$(printf '%s\n' "$out" | wc -l)" "8"

printf 'foo\nbar baz\nqux\nquux\n' >"$TMP/fallback.txt"
out="$(autofollow_release_diagnostic_lines "$TMP/fallback.txt")"
check "分類が無いときは末尾 3 行" assert_eq "$(printf '%s\n' "$out" | wc -l)" "3"
check "末尾 3 行の内容（bar baz）" assert_contains "$out" "bar baz"
check "末尾 3 行に foo は入らない" assert_not_contains "$out" "foo"

: >"$TMP/empty.txt"
out="$(autofollow_release_diagnostic_lines "$TMP/empty.txt")"
check "空ファイルは何も出さない" assert_eq "$out" ""
out="$(autofollow_release_diagnostic_lines "$TMP/missing.txt")"
check "存在しないファイルは何も出さない" assert_eq "$out" ""

printf '取得できませんでした\nTOKEN=abcdef123456\n' >"$TMP/secret-fallback.txt"
out="$(autofollow_release_diagnostic_lines "$TMP/secret-fallback.txt")"
check "フォールバックでも秘密を出さない" assert_not_contains "$out" "abcdef123456"

printf '\n結果: PASS=%d FAIL=%d\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]

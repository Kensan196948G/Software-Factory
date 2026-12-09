#!/usr/bin/env bash
# backup.sh の保持期間の削除と、R2 送信マーカー（<base>.dump.r2.json）の後始末のテスト（B10-6）。
# 対象は scripts/ops/lib/backup-retention.sh の関数だけ。実 DB・pg_dump・実バックアップには触れない。
# 一時ディレクトリに「古い/新しい」ダミーを作り、mtime で保持期間を再現する。
#
# 実行: bash scripts/ops/tests/backup-retention.test.sh
# 終了コード: 0=全件成功 / 1=失敗あり
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TEST_DIR/../../.." && pwd)"
LIB="$ROOT/scripts/ops/lib/backup-retention.sh"
TMP="$(mktemp -d)"
DB="mirai_sf"
BASE="$DB-20261209T000000Z"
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
assert_exists() {
  if [[ -e "$1" ]]; then return 0; fi
  printf '  残すべきものがありません: %s\n' "$1" >&2
  return 1
}
assert_missing() {
  if [[ ! -e "$1" && ! -L "$1" ]]; then return 0; fi
  printf '  消すべきものが残っています: %s\n' "$1" >&2
  return 1
}
assert_symlink() {
  if [[ -L "$1" ]]; then return 0; fi
  printf '  シンボリックリンクではありません: %s\n' "$1" >&2
  return 1
}
assert_eq() {
  if [[ "$1" == "$2" ]]; then return 0; fi
  printf '  期待: %s / 実際: %s\n' "$2" "$1" >&2
  return 1
}

# shellcheck source=scripts/ops/lib/backup-retention.sh
. "$LIB"

# 古い（保持期間 14 日を超える）ファイルと、新しいファイルを作る。
make_old() { printf 'old\n' >"$1"; chmod 600 "$1"; touch -d '20 days ago' "$1"; }
make_new() { printf 'new\n' >"$1"; chmod 600 "$1"; }

printf '== 静的検査 ==\n'
if bash -n "$LIB"; then pass "bash -n backup-retention.sh"; else fail "bash -n backup-retention.sh"; fi
if bash -n "${BASH_SOURCE[0]}"; then pass "bash -n テストスクリプト"; else fail "bash -n テストスクリプト"; fi
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -x "$LIB"; then pass "shellcheck backup-retention.sh"; else fail "shellcheck backup-retention.sh"; fi
  if shellcheck -x "${BASH_SOURCE[0]}"; then pass "shellcheck テストスクリプト"; else fail "shellcheck テストスクリプト"; fi
elif [[ "${CI:-}" == true ]]; then
  fail "shellcheck が見つかりません（CI=true では必須）"
else
  printf 'SKIP: shellcheck が無いため構文検査のみ（ローカルのみ許容。CI=true では FAIL）\n'
fi

printf '\n== 1. 保持期間を超えた dump/manifest/マーカーはすべて削除 ==\n'
CASE="$TMP/case1"
mkdir -p "$CASE"
make_old "$CASE/$DB-20261101T000000Z.dump"
make_old "$CASE/$DB-20261101T000000Z.manifest.tsv"
make_old "$CASE/$DB-20261101T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "dump を削除" assert_missing "$CASE/$DB-20261101T000000Z.dump"
check "manifest を削除" assert_missing "$CASE/$DB-20261101T000000Z.manifest.tsv"
check "対応するマーカーも削除" assert_missing "$CASE/$DB-20261101T000000Z.dump.r2.json"
check "削除ファイル数 2" assert_eq "$BACKUP_PRUNE_REMOVED_FILES" "2"
check "削除マーカー数 1" assert_eq "$BACKUP_PRUNE_REMOVED_MARKERS" "1"

printf '\n== 2. 保持期間内の dump/manifest/マーカーは残す ==\n'
CASE="$TMP/case2"
mkdir -p "$CASE"
make_new "$CASE/$DB-20261208T000000Z.dump"
make_new "$CASE/$DB-20261208T000000Z.manifest.tsv"
make_new "$CASE/$DB-20261208T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "新しい dump は残す" assert_exists "$CASE/$DB-20261208T000000Z.dump"
check "新しい manifest は残す" assert_exists "$CASE/$DB-20261208T000000Z.manifest.tsv"
check "新しいマーカーは残す" assert_exists "$CASE/$DB-20261208T000000Z.dump.r2.json"
check "削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_FILES" "0"
check "マーカー削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_MARKERS" "0"

printf '\n== 3. 古い dump とマーカー（manifest なし）は削除 ==\n'
CASE="$TMP/case3"
mkdir -p "$CASE"
make_old "$CASE/$DB-20261102T000000Z.dump"
make_old "$CASE/$DB-20261102T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "dump を削除" assert_missing "$CASE/$DB-20261102T000000Z.dump"
check "対応するマーカーを削除" assert_missing "$CASE/$DB-20261102T000000Z.dump.r2.json"
check "削除ファイル数 1" assert_eq "$BACKUP_PRUNE_REMOVED_FILES" "1"
check "削除マーカー数 1" assert_eq "$BACKUP_PRUNE_REMOVED_MARKERS" "1"

printf '\n== 4. dump が残っている（新しい）ときはマーカーを消さない ==\n'
CASE="$TMP/case4"
mkdir -p "$CASE"
make_new "$CASE/$DB-20261208T000000Z.dump"
make_old "$CASE/$DB-20261208T000000Z.manifest.tsv"
make_new "$CASE/$DB-20261208T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "古い manifest は削除" assert_missing "$CASE/$DB-20261208T000000Z.manifest.tsv"
check "新しい dump は残す" assert_exists "$CASE/$DB-20261208T000000Z.dump"
check "マーカーは残す（dump があるため）" assert_exists "$CASE/$DB-20261208T000000Z.dump.r2.json"
check "マーカー削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_MARKERS" "0"

printf '\n== 5. マーカーがシンボリックリンクなら削除しない（リンク先も残す） ==\n'
CASE="$TMP/case5"
mkdir -p "$CASE"
make_old "$CASE/$DB-20261103T000000Z.dump"
printf 'target\n' >"$CASE/target.txt"
ln -s "$CASE/target.txt" "$CASE/$DB-20261103T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "dump は削除" assert_missing "$CASE/$DB-20261103T000000Z.dump"
check "マーカー（symlink）は残す" assert_symlink "$CASE/$DB-20261103T000000Z.dump.r2.json"
check "リンク先は残す" assert_exists "$CASE/target.txt"
check "マーカー削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_MARKERS" "0"

printf '\n== 6. 別 DB の古いファイルには触らない ==\n'
CASE="$TMP/case6"
mkdir -p "$CASE"
make_old "$CASE/otherdb-20261101T000000Z.dump"
make_old "$CASE/otherdb-20261101T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "別 DB の dump は残す" assert_exists "$CASE/otherdb-20261101T000000Z.dump"
check "別 DB のマーカーは残す" assert_exists "$CASE/otherdb-20261101T000000Z.dump.r2.json"
check "削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_FILES" "0"

printf '\n== 7. 手動の dump（命名が違う）には触らない ==\n'
CASE="$TMP/case7"
mkdir -p "$CASE"
make_old "$CASE/$DB-pre0007-20261031T184128.dump"
make_old "$CASE/$DB-pre0007-20261031T184128.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "手動 dump は残す" assert_exists "$CASE/$DB-pre0007-20261031T184128.dump"
check "手動 dump のマーカーは残す" assert_exists "$CASE/$DB-pre0007-20261031T184128.dump.r2.json"
check "削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_FILES" "0"

printf '\n== 8. 既存の孤児マーカー（dump が無い）は一括削除しない ==\n'
CASE="$TMP/case8"
mkdir -p "$CASE"
make_old "$CASE/$DB-20261001T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "孤児マーカーは残す（運用判断）" assert_exists "$CASE/$DB-20261001T000000Z.dump.r2.json"
check "削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_FILES" "0"
check "マーカー削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_MARKERS" "0"

printf '\n== 9. 今回作った base のファイルは古くても残す ==\n'
CASE="$TMP/case9"
mkdir -p "$CASE"
make_old "$CASE/$BASE.dump"
make_old "$CASE/$BASE.manifest.tsv"
make_old "$CASE/$BASE.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "今回の dump は残す" assert_exists "$CASE/$BASE.dump"
check "今回の manifest は残す" assert_exists "$CASE/$BASE.manifest.tsv"
check "今回のマーカーは残す" assert_exists "$CASE/$BASE.dump.r2.json"
check "削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_FILES" "0"

printf '\n== 10. マーカーがディレクトリなら削除しない ==\n'
CASE="$TMP/case10"
mkdir -p "$CASE"
make_old "$CASE/$DB-20261104T000000Z.dump"
mkdir -p "$CASE/$DB-20261104T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "dump は削除" assert_missing "$CASE/$DB-20261104T000000Z.dump"
check "マーカー（directory）は残す" assert_exists "$CASE/$DB-20261104T000000Z.dump.r2.json"
check "マーカー削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_MARKERS" "0"

printf '\n== 11. dump がシンボリックリンクなら削除しない ==\n'
CASE="$TMP/case11"
mkdir -p "$CASE"
printf 'real\n' >"$CASE/real.dump"
ln -s "$CASE/real.dump" "$CASE/$DB-20261105T000000Z.dump"
make_old "$CASE/$DB-20261105T000000Z.dump.r2.json"
backup_prune_old_backups "$CASE" "$DB" "$BASE" 14
check "symlink の dump は残す" assert_symlink "$CASE/$DB-20261105T000000Z.dump"
check "リンク先は残す" assert_exists "$CASE/real.dump"
check "削除 0 件" assert_eq "$BACKUP_PRUNE_REMOVED_FILES" "0"

printf '\n結果: PASS=%d FAIL=%d\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]

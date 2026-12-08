#!/usr/bin/env bash
# scripts/ops/slo-report.sh の保持期間（B3-4。既定 90 日・--keep-days N・0 で無効）の単体テスト。
# 実機の state（~/.local/state/mirai-sf）・DB・systemd・ネットワークには触れない。
# HOME と MIRAI_SF_SLO_DIR を一時ディレクトリへ差し替え、health-snapshot --report は偽 HOME の
# 記録だけを読む（レポートの集計は本物の health-snapshot をそのまま使う）。
#
# 検証する内容:
#   - 既定 90 日: 91 日前は削除、90 日前・89 日前・当日は残す（境界）
#   - 対象は availability-YYYY-MM-DD.json の通常ファイルだけ（別名・別拡張子・ディレクトリは残す）
#   - シンボリックリンクは削除しない（リンク先のファイルを消さない）
#   - --keep-days N で期間を変えられる / MIRAI_SF_SLO_KEEP_DAYS でも指定できる
#   - --keep-days 0 で無効（削除しない）
#   - 不正な --keep-days は終了コード 1（値をログへ出さない）
#   - 集計が不完全（exit 1）でもファイルは保存し、保持期間の削除は行う
#   - 保存したレポートが 0600・ディレクトリが 0700
#   - 既存の --days は後方互換（そのまま動く）
#
# 実行: bash scripts/ops/tests/slo-report-retention.test.sh
# 終了コード: 0=全件成功 / 1=失敗あり
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TEST_DIR/../../.." && pwd)"
SLO_REPORT="$ROOT/scripts/ops/slo-report.sh"
TMP="$(mktemp -d)"
TEST_HOME="$TMP/home"
SLO_DIR="$TMP/slo"
PASS=0
FAIL=0
RUN_CODE=0
RUN_OUT=""

cleanup() { rm -rf -- "$TMP"; }
trap cleanup EXIT

pass() { printf 'PASS: %s\n' "$*"; PASS=$((PASS + 1)); }
fail() { printf 'FAIL: %s\n' "$*"; FAIL=$((FAIL + 1)); }
check() {
  local label="$1"
  shift
  if "$@"; then pass "$label"; else fail "$label"; fi
}

# 直近の失敗の出力を添えて返す
dump_run() {
  printf '  終了コード: %s\n  --- 出力 ---\n%s\n  ----------\n' "$RUN_CODE" "$RUN_OUT" >&2
}
assert_code() {
  if [[ "$RUN_CODE" == "$1" ]]; then return 0; fi
  printf '  終了コード: 期待 %s / 実際 %s\n' "$1" "$RUN_CODE" >&2
  dump_run
  return 1
}
assert_out_contains() {
  if [[ "$RUN_OUT" == *"$1"* ]]; then return 0; fi
  printf '  出力に「%s」がありません\n' "$1" >&2
  dump_run
  return 1
}
assert_out_not_contains() {
  if [[ "$RUN_OUT" != *"$1"* ]]; then return 0; fi
  printf '  出力に「%s」が出ています\n' "$1" >&2
  dump_run
  return 1
}
assert_exists() {
  if [[ -e "$1" ]]; then return 0; fi
  printf '  %s がありません（残すべきファイル）\n' "$1" >&2
  dump_run
  return 1
}
assert_missing() {
  if [[ ! -e "$1" ]]; then return 0; fi
  printf '  %s が残っています（削除すべきファイル）\n' "$1" >&2
  dump_run
  return 1
}
assert_is_symlink() {
  if [[ -L "$1" ]]; then return 0; fi
  printf '  %s がシンボリックリンクではありません（削除しない対象）\n' "$1" >&2
  dump_run
  return 1
}
assert_mode() {
  local actual
  actual="$(stat -c '%a' "$1" 2>/dev/null)"
  if [[ "$actual" == "$2" ]]; then return 0; fi
  printf '  %s の権限が %s ではありません（実際: %s）\n' "$1" "$2" "$actual" >&2
  return 1
}

day() { TZ=Asia/Tokyo date -d "$1" +%F; }

# health-snapshot --report が exit 0 になるよう、偽 HOME に当日の記録を 1 行ずつ置く
seed_health() {
  local at month state env line dir
  at="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  month="${at:0:7}"
  for env in staging production; do
    if [[ "$env" == staging ]]; then state="mirai-sf"; else state="mirai-sf-prod"; fi
    dir="$TEST_HOME/.local/state/$state/availability"
    mkdir -p "$dir"
    chmod 700 "$dir"
    line="{\"at\":\"$at\",\"env\":\"$env\",\"httpStatus\":200,\"ms\":5,\"appStatus\":\"ok\",\"commit\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"dbOk\":true,\"error\":null}"
    printf '%s\n' "$line" >"$dir/$month.jsonl"
    chmod 600 "$dir/$month.jsonl"
  done
}

# 保持期間のテスト用に、SLO ディレクトリを作り直す（前のケースのファイルを残さない）
reset_slo() {
  rm -rf -- "$SLO_DIR"
  mkdir -p "$SLO_DIR"
  chmod 700 "$SLO_DIR"
}

# 空のファイルを作る（中身は問わない）
touch_slo() { : >"$SLO_DIR/$1"; chmod 600 "$SLO_DIR/$1"; }

run_slo_with_home() {
  local home="$1"
  shift
  RUN_OUT="$(HOME="$home" MIRAI_SF_SLO_DIR="$SLO_DIR" bash "$SLO_REPORT" "$@" 2>&1)"
  RUN_CODE=$?
}
run_slo() { run_slo_with_home "$TEST_HOME" "$@"; }

mkdir -p "$TEST_HOME"
seed_health

TODAY="$(day now)"
OLD_91="$(day '-91 days')"
OLD_400="$(day '-400 days')"
OLD_250="$(day '-250 days')"
OLD_300="$(day '-300 days')"
KEEP_90="$(day '-90 days')"
KEEP_89="$(day '-89 days')"

printf '== 1. 既定 90 日（境界・対象パターン・シンボリックリンク） ==\n'
reset_slo
touch_slo "availability-$OLD_91.json"
touch_slo "availability-$OLD_400.json"
touch_slo "availability-$KEEP_90.json"
touch_slo "availability-$KEEP_89.json"
touch_slo "availability-$TODAY.json"
# 対象外（このパターンに一致しないもの）
touch_slo "availability-$OLD_250.json.bak"
touch_slo "availability-2020-01-01.JSON"
touch_slo "availability-2020-1-1.json"
touch_slo "xavailability-2020-01-01.json"
touch_slo "notes.json"
mkdir -p "$SLO_DIR/availability-$OLD_300.json"
# シンボリックリンク（古い日付の名前）→ リンク先は残す
mkdir -p "$TMP/outside"
printf 'keep me\n' >"$TMP/outside/target.json"
ln -s "$TMP/outside/target.json" "$SLO_DIR/availability-$OLD_250.json"

run_slo
check "1-1 終了コード 0（集計は完全）" assert_code 0
check "1-2 91 日前を削除" assert_missing "$SLO_DIR/availability-$OLD_91.json"
check "1-3 400 日前を削除" assert_missing "$SLO_DIR/availability-$OLD_400.json"
check "1-4 90 日前は残す（境界）" assert_exists "$SLO_DIR/availability-$KEEP_90.json"
check "1-5 89 日前は残す" assert_exists "$SLO_DIR/availability-$KEEP_89.json"
check "1-6 当日は残す" assert_exists "$SLO_DIR/availability-$TODAY.json"
check "1-7 別名（.json.bak）は残す" assert_exists "$SLO_DIR/availability-$OLD_250.json.bak"
check "1-8 大文字拡張子は残す" assert_exists "$SLO_DIR/availability-2020-01-01.JSON"
check "1-9 桁の足りない日付は残す" assert_exists "$SLO_DIR/availability-2020-1-1.json"
check "1-10 前方に別名があるものは残す" assert_exists "$SLO_DIR/xavailability-2020-01-01.json"
check "1-11 無関係なファイルは残す" assert_exists "$SLO_DIR/notes.json"
check "1-12 同名のディレクトリは残す" assert_exists "$SLO_DIR/availability-$OLD_300.json"
check "1-13 シンボリックリンクは残す" assert_is_symlink "$SLO_DIR/availability-$OLD_250.json"
check "1-14 リンク先のファイルは残す" assert_exists "$TMP/outside/target.json"
check "1-15 削除件数がログに出る（2 件）" assert_out_contains "古いレポートを削除しました: 2 件"
check "1-16 基準日がログに出る" assert_out_contains "基準日 $(day '-90 days') より前"
check "1-17 レポートは 0600" assert_mode "$SLO_DIR/availability-$TODAY.json" 600
check "1-18 ディレクトリは 0700" assert_mode "$SLO_DIR" 700

printf '\n== 2. --keep-days 7 ==\n'
reset_slo
touch_slo "availability-$(day '-8 days').json"
touch_slo "availability-$(day '-6 days').json"
run_slo --keep-days 7
check "2-1 終了コード 0" assert_code 0
check "2-2 8 日前を削除" assert_missing "$SLO_DIR/availability-$(day '-8 days').json"
check "2-3 6 日前は残す" assert_exists "$SLO_DIR/availability-$(day '-6 days').json"
check "2-4 削除件数 1 件" assert_out_contains "古いレポートを削除しました: 1 件（keep-days=7"

printf '\n== 3. 環境変数 MIRAI_SF_SLO_KEEP_DAYS ==\n'
reset_slo
touch_slo "availability-$(day '-11 days').json"
touch_slo "availability-$(day '-9 days').json"
RUN_OUT="$(HOME="$TEST_HOME" MIRAI_SF_SLO_DIR="$SLO_DIR" MIRAI_SF_SLO_KEEP_DAYS=10 bash "$SLO_REPORT" 2>&1)"
RUN_CODE=$?
check "3-1 終了コード 0" assert_code 0
check "3-2 11 日前を削除（既定 90 ではなく 10 日）" assert_missing "$SLO_DIR/availability-$(day '-11 days').json"
check "3-3 9 日前は残す" assert_exists "$SLO_DIR/availability-$(day '-9 days').json"

printf '\n== 4. --keep-days 0 は無効 ==\n'
reset_slo
touch_slo "availability-$(day '-999 days').json"
run_slo --keep-days 0
check "4-1 終了コード 0" assert_code 0
check "4-2 どれも削除しない" assert_exists "$SLO_DIR/availability-$(day '-999 days').json"
check "4-3 無効であることをログに出す" assert_out_contains "保持期間: 無効（--keep-days 0）"

printf '\n== 5. 不正な --keep-days（値を出さない） ==\n'
reset_slo
touch_slo "availability-$(day '-500 days').json"
run_slo --keep-days abc
check "5-1 終了コード 1" assert_code 1
check "5-2 削除しない" assert_exists "$SLO_DIR/availability-$(day '-500 days').json"
check "5-3 値をログへ出さない" assert_out_not_contains "abc"
run_slo --keep-days 99999
check "5-4 範囲外は終了コード 1" assert_code 1
check "5-5 値（99999）をログへ出さない" assert_out_not_contains "99999"

printf '\n== 6. --help ==\n'
run_slo --help
check "6-1 終了コード 0" assert_code 0
check "6-2 --keep-days を説明する" assert_out_contains "--keep-days N"
check "6-3 既定 90 を説明する" assert_out_contains "既定 90"

printf '\n== 7. 後方互換（--days）==\n'
reset_slo
touch_slo "availability-$(day '-95 days').json"
run_slo --days 7
check "7-1 --days 7 で終了コード 0" assert_code 0
check "7-2 集計期間が 7 日" assert_out_contains "期間 7 日"
check "7-3 既定 90 日で 95 日前を削除" assert_missing "$SLO_DIR/availability-$(day '-95 days').json"

printf '\n== 8. 集計が不完全（exit 1）でも保存し、削除は行う ==\n'
reset_slo
touch_slo "availability-$(day '-200 days').json"
EMPTY_HOME="$TMP/home-empty"
mkdir -p "$EMPTY_HOME"
run_slo_with_home "$EMPTY_HOME"
check "8-1 終了コード 1（サンプル不足を隠さない）" assert_code 1
check "8-2 それでも当日のレポートは保存する" assert_exists "$SLO_DIR/availability-$TODAY.json"
check "8-3 保持期間の削除は行う" assert_missing "$SLO_DIR/availability-$(day '-200 days').json"
check "8-4 不完全であることをログに出す" assert_out_contains "SLO レポート NG"

printf '\n== 9. 古いファイルが無いとき（0 件）==\n'
reset_slo
touch_slo "availability-$TODAY.json"
run_slo
check "9-1 終了コード 0" assert_code 0
check "9-2 0 件でもログに出す" assert_out_contains "古いレポートを削除しました: 0 件"

printf '\n== 10. find の失敗は削除せず exit 1 ==\n'
reset_slo
touch_slo "availability-$OLD_400.json"
mkdir -p "$TMP/fake-find"
cat >"$TMP/fake-find/find" <<'FAKE'
#!/bin/sh
exit 1
FAKE
chmod +x "$TMP/fake-find/find"
RUN_OUT="$(HOME="$TEST_HOME" MIRAI_SF_SLO_DIR="$SLO_DIR" PATH="$TMP/fake-find:$PATH" bash "$SLO_REPORT" 2>&1)"
RUN_CODE=$?
check "10-1 終了コード 1" assert_code 1
check "10-2 古いファイルは残す" assert_exists "$SLO_DIR/availability-$OLD_400.json"
check "10-3 列挙の失敗をログに出す" assert_out_contains "列挙に失敗"

printf '\n== 11. rm の失敗は exit 1 でファイルを残す ==\n'
reset_slo
touch_slo "availability-$OLD_400.json"
mkdir -p "$TMP/fake-rm"
cat >"$TMP/fake-rm/rm" <<'FAKE'
#!/bin/sh
# 保存先の日次レポート本体（availability-YYYY-MM-DD.json）だけ失敗させる。
# 一時ファイル（availability-YYYY-MM-DD.json.tmp.PID）や .err.PID は通常どおり消す。
for a in "$@"; do
  case "${a##*/}" in
    availability-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].json) exit 1 ;;
  esac
done
exec /bin/rm "$@"
FAKE
chmod +x "$TMP/fake-rm/rm"
RUN_OUT="$(HOME="$TEST_HOME" MIRAI_SF_SLO_DIR="$SLO_DIR" PATH="$TMP/fake-rm:$PATH" bash "$SLO_REPORT" 2>&1)"
RUN_CODE=$?
check "11-1 終了コード 1" assert_code 1
check "11-2 ファイルは残す" assert_exists "$SLO_DIR/availability-$OLD_400.json"
check "11-3 削除の失敗をログに出す" assert_out_contains "削除に失敗"

printf '\n結果: PASS=%d FAIL=%d\n' "$PASS" "$FAIL"
# 既存の ops テストと同じく最後のコマンドの終了コードで返す（0=全件成功 / 1=失敗あり）
[[ "$FAIL" == 0 ]]

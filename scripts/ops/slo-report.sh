#!/usr/bin/env bash
# 可用性（SLO）の日次レポート（B2-5）。
#
# 目的: 月間可用性（目標 99.5%。docs/production/07-slo-and-measurement.md §4）の判断材料を、
# journal の保持に依存せず 1 日 1 ファイルで残す。`health-snapshot.mjs --report` の集計
# （サンプル数・成功率・連続失敗の最大・最終成功時刻・commit の種類数）を JSON のまま保存する。
# 合否は判定しない（health-snapshot の --report と同じ。表示のみ）。
#
#   bash scripts/ops/slo-report.sh                  # 直近 30 日
#   bash scripts/ops/slo-report.sh --days 7         # 直近 7 日
#   bash scripts/ops/slo-report.sh --keep-days 30   # 保持期間を 30 日に変える
#   bash scripts/ops/slo-report.sh --keep-days 0    # 古いレポートを削除しない
#
# 保存先: ~/.local/state/mirai-sf/slo/availability-YYYY-MM-DD.json（JST の日付。
#         MIRAI_SF_SLO_DIR で差し替え可）
#   - ディレクトリは 0700、ファイルは 0600（umask 077 と明示 chmod）
#   - 同じディレクトリの一時ファイルへ書いてから mv で置き換える（途中の欠けた JSON を残さない）
#   - 同じ日に再実行したら上書きする（最新の集計を正とする）
#
# 保持期間（B3-4・2026-12-08 追加）:
#   保存に成功した回に、同じディレクトリの availability-YYYY-MM-DD.json のうち
#   **既定 90 日より古いもの**を削除する（--keep-days N で変更、0 で無効。
#   環境変数 MIRAI_SF_SLO_KEEP_DAYS でも指定できる）。
#   - 対象は「availability-YYYY-MM-DD.json という名前の通常ファイル」だけ。
#     サブディレクトリ・別名のファイル（*.json.bak 等）には触れない。
#   - シンボリックリンクは削除しない（リンク先のファイルを消さない）。
#   - 今日のファイル（削除基準日より新しい）は消さない。JST の日付で比較する。
#   - 削除した件数だけをログに出す（ファイルの中身・パス一覧は出さない）。
#   - --keep-days 0 のときは削除しない（無効）。
#
# 終了コード: 0=保存できた / 1=保存できなかった、集計が不完全（データ不足・不正な行）、
#   または古いレポートの削除に失敗（保存したレポートは残す）。
#   health-snapshot の --report は「サンプルが無い・読めない行がある」とき exit 1 を返すが、
#   その場合も正しい JSON は出るため、**ファイルは残して exit 1**（証跡を捨てない）。
#   JSON を出せなかった場合（スクリプトの異常）だけはファイルを置き換えない。
#
# 秘密情報は扱わない: 読むのは health-snapshot の集計結果だけで、設定ファイル・DB・
# トークンには触れない。本文（JSON）はログへ流さず、要約だけを 1 行で出す。
# 状態ディレクトリのパスはログに出す（runbook に記載済みの固定パス）。
set -euo pipefail
# 途中で作るファイルを既定で 0600 にする（レポートに個人情報は無いが、状態は 0600 で揃える）
umask 077

# shellcheck source=./lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

usage() {
  cat <<'USAGE'
使い方: bash scripts/ops/slo-report.sh [--days N] [--keep-days N]
  --days N       集計する期間（日）。既定 30、1〜365。
  --keep-days N  保存済みレポートの保持期間（日）。既定 90、0〜3650。0 で無効（削除しない）。
                 対象は availability-YYYY-MM-DD.json の通常ファイルだけ（シンボリックリンクは消さない）。
  --help         この使い方を表示する。
保存先: ~/.local/state/mirai-sf/slo/availability-YYYY-MM-DD.json（0600。ディレクトリ 0700）
終了コード: 0=保存できた / 1=保存できなかった、または集計が不完全、または削除に失敗
USAGE
}

days="${MIRAI_SF_SLO_DAYS:-30}"
keep_days="${MIRAI_SF_SLO_KEEP_DAYS:-90}"
while (($# > 0)); do
  case "$1" in
    --days)
      (($# >= 2)) || die "--days に値がありません"
      days="$2"
      shift 2
      ;;
    --days=*)
      days="${1#--days=}"
      shift
      ;;
    --keep-days)
      (($# >= 2)) || die "--keep-days に値がありません"
      keep_days="$2"
      shift 2
      ;;
    --keep-days=*)
      keep_days="${1#--keep-days=}"
      shift
      ;;
    --help | -h)
      usage
      exit 0
      ;;
    *)
      # 値をそのまま出さない（想定外の引数に秘密が混ざる可能性を考えない）
      die "不明な引数です（値をログへは出しません）"
      ;;
  esac
done
[[ "$days" =~ ^[1-9][0-9]{0,2}$ ]] || die "--days は 1〜365 の整数で指定してください（値はログへ出しません）"
((days <= 365)) || die "--days は 1〜365 の整数で指定してください（値はログへ出しません）"
[[ "$keep_days" =~ ^[0-9]{1,4}$ ]] || die "--keep-days は 0〜3650 の整数で指定してください（値はログへ出しません）"
((keep_days <= 3650)) || die "--keep-days は 0〜3650 の整数で指定してください（値はログへ出しません）"

# 保持期間を超えた日次レポートを削除する（B3-4）。削除した件数をログに出す。
#   対象: $1 直下の availability-YYYY-MM-DD.json に一致する通常ファイルだけ。
#   除外: シンボリックリンク（リンク先を消さない）・サブディレクトリ・別名のファイル。
#   比較: JST の日付。$2 日より古い（削除基準日より前の）ものを消す。$2=0 は無効。
#   戻り値: 0=削除できた（0 件を含む）/ 1=基準日を計算できない・削除に失敗した
prune_old_reports() {
  local dir="$1" keep="$2" cutoff="" path name date_text deleted=0 failed=0 list_file=""
  if ((keep == 0)); then
    log "保持期間: 無効（--keep-days 0）。古いレポートは削除しません"
    return 0
  fi
  cutoff="$(TZ=Asia/Tokyo date -d "-${keep} days" +%F)" || {
    log "保持期間: 基準日を計算できないため削除しません（keep-days=${keep}）"
    return 1
  }
  # find の失敗を握りつぶさない（列挙できなかった場合は削除しない）。
  list_file="$(mktemp)" || {
    log "保持期間: 一時ファイルを作れないため削除しません（keep-days=${keep}）"
    return 1
  }
  if ! find "$dir" -mindepth 1 -maxdepth 1 -type f -name 'availability-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].json' -print0 >"$list_file" 2>/dev/null; then
    log "保持期間: 対象ファイルの列挙に失敗したため削除しません（keep-days=${keep}）"
    rm -f -- "$list_file"
    return 1
  fi
  while IFS= read -r -d '' path; do
    name="${path##*/}"
    [[ "$name" =~ ^availability-([0-9]{4}-[0-9]{2}-[0-9]{2})\.json$ ]] || continue
    date_text="${BASH_REMATCH[1]}"
    # 数字だけにして整数で比べる（ロケールの照合順に依存させない）。年 4 桁固定なので 10# で足りる
    ((10#${date_text//-/} < 10#${cutoff//-/})) || continue
    # find -type f でシンボリックリンクは来ないが、二重に確かめる（リンク先を消さない）
    if [[ -L "$path" || ! -f "$path" ]]; then
      continue
    fi
    if rm -f -- "$path"; then
      deleted=$((deleted + 1))
    else
      failed=$((failed + 1))
    fi
  done < "$list_file"
  rm -f -- "$list_file"
  log "古いレポートを削除しました: ${deleted} 件（keep-days=${keep}、基準日 ${cutoff} より前。対象は availability-YYYY-MM-DD.json の通常ファイルのみ）"
  if ((failed > 0)); then
    log "古いレポートの削除に失敗: ${failed} 件（権限等。ファイルは残っています）"
    return 1
  fi
  return 0
}

ops_use_node

out_dir="${MIRAI_SF_SLO_DIR:-$HOME/.local/state/mirai-sf/slo}"
# 削除（保持期間）を行うため、保存先が空・ルートでないことを先に確かめる
[[ -n "$out_dir" && "$out_dir" != "/" ]] || die "保存先に空・/ は指定できません"
day="$(TZ=Asia/Tokyo date +%F)"
out="$out_dir/availability-$day.json"
tmp="$out.tmp.$$"
tmp_err="$out.err.$$"
cleanup() { rm -f "$tmp" "$tmp_err"; }
trap cleanup EXIT

if [[ -e "$out_dir" && ! -d "$out_dir" ]]; then
  die "保存先がディレクトリではありません: $out_dir"
fi
mkdir -p "$out_dir" || die "保存先のディレクトリを作れません: $out_dir"
chmod 700 "$out_dir" || die "保存先のディレクトリの権限を 0700 にできません: $out_dir"

log "SLO レポートを集計します（期間 ${days} 日）"
status=0
if ! node "$OPS_ROOT/scripts/ops/health-snapshot.mjs" --report --days "$days" --json >"$tmp" 2>"$tmp_err"; then
  # health-snapshot の終了コード 1 は「集計はできたがデータ不足・不正な行がある」。
  # 2 は引数不正（このスクリプトの --days 検査を通っていれば起きない）。
  # どちらもレポート自体は残す価値があるため、JSON を検証したうえでファイルは保存し、exit 1 を返す。
  status=1
  if [[ -s "$tmp_err" ]]; then
    # health-snapshot のエラーはこのリポジトリの固定文言（使用方法・引数の説明）だけで秘密を含まない
    while IFS= read -r line; do log "health-snapshot: $line"; done < <(tr -d '\r' <"$tmp_err" | tail -n 3)
  fi
fi

# JSON として読めることを確かめてから置き換える（壊れた出力で前日の正しいファイルを壊さない）
if [[ ! -s "$tmp" ]] || ! node -e '
  const fs = require("node:fs");
  const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!report || typeof report !== "object" || Array.isArray(report)) throw new Error("not an object");
' "$tmp"; then
  log "レポートを保存しませんでした（health-snapshot が JSON を出力できませんでした）"
  exit 1
fi

chmod 600 "$tmp"
mv -f "$tmp" "$out"
rm -f "$tmp_err"

# 本文は出さず、要約だけを 1 行で出す（環境名・件数・成功率・期間）
node -e '
  const fs = require("node:fs");
  const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const parts = [];
  for (const [name, env] of Object.entries(report.environments ?? {})) {
    parts.push(`${name}: サンプル ${env.samples ?? 0} 件 / 成功 ${env.successRatePercent ?? "-"}%`);
  }
  console.log(
    `dataStatus=${report.dataStatus} 期間=${report.window?.days ?? "?"} 日 ${parts.join(" / ")}`,
  );
  for (const reason of Array.isArray(report.reasons) ? report.reasons : []) console.log(`理由: ${reason}`);
' "$out" | while IFS= read -r line; do log "$line"; done

log "保存しました: $out（$(stat -c '%s' "$out") バイト、0600）"

# 保持期間を超えた古いレポートを削除する（保存が成功した回だけ。B3-4）。
# 削除に失敗しても、いま保存したレポートは残す（証跡を捨てない）。終了コードは 1 にする。
retention_ok=1
if [[ "$out_dir" != "/" ]] && ! prune_old_reports "$out_dir" "$keep_days"; then
  retention_ok=0
  status=1
fi

if [[ "$status" -eq 0 ]]; then
  log "SLO レポート OK（集計は完全。合否の判定はしない。古いレポートの削除も完了）"
elif [[ "$retention_ok" -eq 0 ]]; then
  log "SLO レポート NG（古いレポートの削除に失敗。集計の状態は上の dataStatus / 理由を確認）"
else
  log "SLO レポート NG（集計が不完全。理由は上の dataStatus / 理由を確認）"
fi
exit "$status"

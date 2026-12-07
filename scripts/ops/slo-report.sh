#!/usr/bin/env bash
# 可用性（SLO）の日次レポート（B2-5）。
#
# 目的: 月間可用性（目標 99.5%。docs/production/07-slo-and-measurement.md §4）の判断材料を、
# journal の保持に依存せず 1 日 1 ファイルで残す。`health-snapshot.mjs --report` の集計
# （サンプル数・成功率・連続失敗の最大・最終成功時刻・commit の種類数）を JSON のまま保存する。
# 合否は判定しない（health-snapshot の --report と同じ。表示のみ）。
#
#   bash scripts/ops/slo-report.sh              # 直近 30 日
#   bash scripts/ops/slo-report.sh --days 7     # 直近 7 日
#
# 保存先: ~/.local/state/mirai-sf/slo/availability-YYYY-MM-DD.json（JST の日付。
#         MIRAI_SF_SLO_DIR で差し替え可）
#   - ディレクトリは 0700、ファイルは 0600（umask 077 と明示 chmod）
#   - 同じディレクトリの一時ファイルへ書いてから mv で置き換える（途中の欠けた JSON を残さない）
#   - 同じ日に再実行したら上書きする（最新の集計を正とする）
#
# 終了コード: 0=保存できた / 1=保存できなかった、または集計が不完全（データ不足・不正な行）。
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
使い方: bash scripts/ops/slo-report.sh [--days N]
  --days N  集計する期間（日）。既定 30、1〜365。
  --help    この使い方を表示する。
保存先: ~/.local/state/mirai-sf/slo/availability-YYYY-MM-DD.json（0600。ディレクトリ 0700）
終了コード: 0=保存できた / 1=保存できなかった、または集計が不完全
USAGE
}

days="${MIRAI_SF_SLO_DAYS:-30}"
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

ops_use_node

out_dir="${MIRAI_SF_SLO_DIR:-$HOME/.local/state/mirai-sf/slo}"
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
if [[ "$status" -eq 0 ]]; then
  log "SLO レポート OK（集計は完全。合否の判定はしない）"
else
  log "SLO レポート NG（集計が不完全。理由は上の dataStatus / 理由を確認）"
fi
exit "$status"

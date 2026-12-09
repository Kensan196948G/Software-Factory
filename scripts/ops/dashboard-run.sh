#!/bin/sh
# 運用ダッシュボードの日次保存ラッパー（B9-3）。
#
# なぜラッパーが要るか:
#   unit から直接 `node scripts/ops/ops-dashboard.mjs --write --prune-days 30` を呼ぶと、node の解決と
#   保存先の確認が unit ごとに散らばる。ここで (1) node の場所を確かめ、(2) 本体を実行し、
#   (3) 保存先ができたことを確認して**要約 1 行（保存先だけ）**を出す（JSON や画面は journal に出さない）。
#
# 前提: カレントディレクトリがリポジトリの root（unit の WorkingDirectory）。
#       本体の `--write` は ~/.local/state/mirai-sf/dashboard/YYYY-MM-DD.json（0600・ディレクトリ 0700）へ
#       保存し、`--prune-days 30` で 30 日より古い YYYY-MM-DD.json を削除する（実装は dev 担当。B9-3）。
#
# 出力: 標準出力は要約 1 行（保存先のみ。~ 表記）。本体の JSON/テキストは出さない。
#       失敗の理由は標準エラーへ。URL・接続文字列・秘密は出さない。
#
# 終了コード: 0=保存できた / 1=本体が失敗した・保存先が無い（--write の実装不一致など）
#             2=実行環境が不正（node 不在・リポジトリ root 以外・HOME 不正・日付の取得失敗）
set -u
umask 077

log() { echo "[mirai-sf-dashboard-run] $*" >&2; }

case "${HOME:-}" in
  /*) ;;
  *)
    log 'HOME が不正なため実行しません（値は表示しません）'
    exit 2
    ;;
esac

if [ ! -f scripts/ops/ops-dashboard.mjs ]; then
  log 'リポジトリの root で実行してください（scripts/ops/ops-dashboard.mjs が見つかりません）'
  exit 2
fi

if command -v node >/dev/null 2>&1; then
  node_bin="$(command -v node)"
elif [ -x /usr/bin/node ]; then
  # systemd の user manager の既定 PATH でも見つかるが、念のため固定の位置も見る
  node_bin=/usr/bin/node
else
  log 'node が見つからないため実行しません（値は表示しません）'
  exit 2
fi

day="$(TZ=Asia/Tokyo date +%F 2>/dev/null)" || {
  log '日付を取得できないため実行しません'
  exit 2
}
case "$day" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
  *)
    log '日付の形式が不正なため実行しません'
    exit 2
    ;;
esac
dashboard_dir="$HOME/.local/state/mirai-sf/dashboard"
out="$dashboard_dir/$day.json"

# 本体の出力（画面/JSON）は journal に出さない。失敗時は stderr だけ残す。
if ! "$node_bin" scripts/ops/ops-dashboard.mjs --write --prune-days 30 >/dev/null; then
  log 'ops-dashboard の実行に失敗しました（--write --prune-days 30）'
  exit 1
fi
if [ ! -s "$out" ]; then
  log 'ops-dashboard は成功しましたが保存先が見つかりません（--write の実装を確認してください）'
  exit 1
fi

# 保存先だけを 1 行で出す（読める形に ~ 表記）
display="$out"
case "$display" in
  "$HOME"/*) display="~${display#"$HOME"}" ;;
esac
printf 'ダッシュボードを保存しました: %s\n' "$display"

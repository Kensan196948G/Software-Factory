#!/bin/sh
# 監査ログの日次アーカイブ用ラッパー（B7-2）。
#
# なぜラッパーが要るか:
#   unit から直接 `tsx scripts/audit-archive.ts` を呼ぶと、node / tsx の解決と設定ファイルの既定が
#   unit ごとに散らばる。ここで (1) 設定ファイル（MIRAI_SF_ENV_FILE）と出力先（AUDIT_ARCHIVE_DIR）の
#   既定を決め、(2) node の場所を確かめ、(3) `with-env.mjs` 経由で本体を実行する。
#   本体（scripts/audit-archive.ts）の仕様は変えない。
#
# 前提: カレントディレクトリがリポジトリの root（unit の WorkingDirectory）。
#       `node_modules/.bin/tsx` と `scripts/audit-archive.ts` を使う。
#
# 環境変数:
#   MIRAI_SF_ENV_FILE    設定ファイル（既定 ~/.config/mirai-sf/preview.conf。本番 unit は prod.conf）
#   AUDIT_ARCHIVE_DIR    アーカイブの出力先（既定 ~/.local/state/mirai-sf/audit。本番 unit は -prod）
#   AUDIT_RETENTION_DAYS 世代（本体の既定は 365 日。指定しない）
#
# 出力: 本体の標準出力（JSON 1 行）をそのまま出す。このラッパーのログは標準エラーへ出す。
#       設定値・接続文字列・秘密は表示しない（設定ファイルのパスも出さない）。
#
# 終了コード: 本体の終了コード（0=OK / 2=ハッシュ連鎖が壊れている等）。
#   node が見つからない・リポジトリ root でない・設定や tsx が無い場合は 2（実行しない）。
set -u
umask 077

log() { echo "[mirai-sf-audit-archive-run] $*" >&2; }

case "${HOME:-}" in
  /*) ;;
  *)
    log 'HOME が不正なため実行しません（値は表示しません）'
    exit 2
    ;;
esac

env_file="${MIRAI_SF_ENV_FILE:-$HOME/.config/mirai-sf/preview.conf}"
archive_dir="${AUDIT_ARCHIVE_DIR:-$HOME/.local/state/mirai-sf/audit}"
export MIRAI_SF_ENV_FILE="$env_file"
export AUDIT_ARCHIVE_DIR="$archive_dir"

if [ ! -f scripts/ops/with-env.mjs ] || [ ! -f scripts/audit-archive.ts ]; then
  log 'リポジトリの root で実行してください（scripts/ops/with-env.mjs と scripts/audit-archive.ts が見つかりません）'
  exit 2
fi

if [ ! -f "$env_file" ]; then
  log '設定ファイルが見つからないため実行しません（パスは表示しません）'
  exit 2
fi

if [ ! -x node_modules/.bin/tsx ]; then
  log 'node_modules/.bin/tsx が見つからないため実行しません（依存関係が未インストールかもしれません）'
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

exec "$node_bin" scripts/ops/with-env.mjs ./node_modules/.bin/tsx scripts/audit-archive.ts

#!/bin/sh
# 失敗通知の設定ファイル（notify.env）の雛形を作る（B5-4）。
#
# 何をするか:
#   ~/.config/mirai-sf/notify.env が無いときだけ、0600 の雛形を作る（親ディレクトリは 0700）。
#   すでにあるファイルは上書きしない（exit 1）。中身はコメントだけで、webhook とメール（SMTP）の
#   両方の設定例を載せる。秘密は入れず CHANGE_ME などのプレースホルダだけを書く。
#
# 本文（deploy/systemd/mirai-sf-onfailure.body.sh）の検査条件を守る:
#   - HOME が本人所有のディレクトリ・group/other に書込み不可・symlink でない
#   - ~/.config が本人所有のディレクトリ・group/other に書込み不可・本人が探索できる（x）・symlink でない
#   - ~/.config/mirai-sf も同じ。無ければ 0700 で作る。既にあれば 0700 に揃える（専用ディレクトリ）。
#   - notify.env は 0600。作成は上書きしない（存在チェック＋noclobber で作成）。
#
# 出力: 作成結果だけ。秘密・URL・パスワードは出力しない（--dry-run は雛形の内容だけを stdout へ出す）。
#
# 使い方:
#   scripts/ops/notify-env-init.sh             # 雛形を作る（既にあれば exit 1）
#   scripts/ops/notify-env-init.sh --dry-run   # 作成内容を表示するだけ（書かない）
#   scripts/ops/notify-env-init.sh --help
#
# 終了コード:
#   0 = 作成した（--dry-run は検証成功）/ 1 = 既にある（上書きしない）・作成に失敗 / 2 = 引数・環境が不正
set -u
umask 077

LOG_PREFIX='[mirai-sf-notify-env-init]'
info() { printf '%s %s\n' "$LOG_PREFIX" "$*"; }
err() { printf '%s %s\n' "$LOG_PREFIX" "$*" >&2; }

usage() {
  printf '%s\n' \
    '使い方: notify-env-init.sh [--dry-run]' \
    '  (引数なし)   ~/.config/mirai-sf/notify.env の雛形を作る（既にあれば上書きしない）' \
    '  --dry-run    作成内容を表示するだけ（書かない）' \
    '  --help       この使い方を表示' \
    '終了コード: 0=作成した / 1=既にある・作成に失敗 / 2=引数・環境が不正'
}

# 雛形（コメントのみ。秘密は入れない。使う方式の行だけコメントを外して CHANGE_ME を置き換える）。
print_template() {
  cat <<'EOF'
# 失敗通知の外部送信の設定（mirai-sf-onfailure@.service が読む。0600・本人所有・リポジトリへ入れない）
# 値は「KEY=value」で書く（export は書かない）。下の例はコメントアウトしてある。
# 使う方式の行だけコメントを外し、CHANGE_ME などを実際の値に置き換える。
# MIRAI_SF_NOTIFY_CMD は「引数なしの絶対パス 1 つ」の実行可能ファイル（ラッパー）を指定する。
# webhook とメールはどちらか 1 つ（両方は指定できない）。
# 詳細: docs/production/66-notification-20261208.md
#
# --- webhook（依存なし。ラッパーを ~/.local/bin に置く例）---
# MIRAI_SF_NOTIFY_CMD=/home/CHANGE_ME/.local/bin/mirai-sf-notify-run.sh
# MIRAI_SF_NOTIFY_URL=https://alerts.example.com/hooks/CHANGE_ME
# MIRAI_SF_NOTIFY_TIMEOUT_MS=5000
#
# --- メール（SMTP。ラッパーは node_modules が解決できるリリースツリー内に置く）---
# MIRAI_SF_NOTIFY_CMD=/home/CHANGE_ME/.local/share/mirai-sf-prod/current/scripts/ops/notify-mail-run.sh
# MIRAI_SF_NOTIFY_MAIL_TO=ops@example.com
# MIRAI_SF_NOTIFY_MAIL_FROM=mirai-sf@localhost
# MIRAI_SF_SMTP_HOST=smtp.example.com
# MIRAI_SF_SMTP_PORT=587
# MIRAI_SF_SMTP_SECURE=false
# MIRAI_SF_SMTP_REQUIRE_TLS=1
# MIRAI_SF_SMTP_USER=CHANGE_ME
# MIRAI_SF_SMTP_PASS=CHANGE_ME
#
# 注意: この雛形は秘密を含まない。パスワード・トークンを書いたら 0600 のまま保つ。
#       変更後は scripts/ops/notify-test.sh --dry-run で設定を確認できる。
EOF
}

dry_run=0
if [ "$#" -gt 1 ]; then
  err '引数が不正です（--dry-run だけを受け付けます）'
  exit 2
fi
case "${1:-}" in
  '') ;;
  --dry-run) dry_run=1 ;;
  --help | -h)
    usage
    exit 0
    ;;
  *)
    err '引数が不正です（--dry-run だけを受け付けます）'
    exit 2
    ;;
esac

# --- 本文と同じ親ディレクトリの検査（値は表示しない） ---
case "${HOME:-}" in
  /*) ;;
  *)
    err 'HOME が不正なため作成できません（環境が不正）'
    exit 2
    ;;
esac
uid="$(id -u)"
home_ok="$(find "$HOME" -maxdepth 0 -type d -user "$uid" ! -perm /022 2>/dev/null)" || home_ok=""
if [ -L "$HOME" ] || [ -z "$home_ok" ]; then
  err 'HOME が本人所有のディレクトリでない・group/other に書込み可能なため作成できません（環境が不正）'
  exit 2
fi

cfgroot="$HOME/.config"
cfgdir="$cfgroot/mirai-sf"
envf="$cfgdir/notify.env"

# ディレクトリが本文の条件（本人所有・group/other 書込みなし・探索可能・symlink でない）を満たすか
dir_is_ok() {
  DIR_OK="$(find "$1" -maxdepth 0 -type d -user "$uid" ! -perm /022 2>/dev/null)" || DIR_OK=""
  if [ -L "$1" ] || [ -z "$DIR_OK" ] || [ ! -x "$1" ]; then return 1; fi
  return 0
}

if [ -e "$cfgroot" ] || [ -L "$cfgroot" ]; then
  if ! dir_is_ok "$cfgroot"; then
    err '.config が本人所有のディレクトリでない・group/other に書込み可能・探索できないのいずれかのため作成できません（環境が不正）'
    exit 2
  fi
fi
if [ -e "$cfgdir" ] || [ -L "$cfgdir" ]; then
  if ! dir_is_ok "$cfgdir"; then
    err '.config/mirai-sf が不正なため作成できません（本人所有・group/other 書込みなし・symlink 不可。環境が不正）'
    exit 2
  fi
fi
if [ -e "$envf" ] || [ -L "$envf" ]; then
  err 'notify.env は既にあります（上書きしません）。変更する場合は編集してください'
  exit 1
fi

if [ "$dry_run" -eq 1 ]; then
  printf '%s %s\n' "$LOG_PREFIX" 'dry-run: ファイルは作りません（作成内容を stdout へ表示します）' >&2
  print_template
  exit 0
fi

# --- 作成（親 0700・ファイル 0600。既存は上書きしない） ---
if ! mkdir -p "$cfgdir" 2>/dev/null; then
  err '設定ディレクトリを作成できません'
  exit 1
fi
if ! dir_is_ok "$cfgdir"; then
  err '作成した設定ディレクトリが不正です（環境が不正）'
  exit 1
fi
# ~/.config は共有ディレクトリなので変更しない。専用の mirai-sf だけ 0700 に揃える（本文の条件は満たしている）。
if ! chmod 700 "$cfgdir" 2>/dev/null; then
  err '設定ディレクトリの権限を 700 にできません'
  exit 1
fi

# noclobber で「無いときだけ作成」する（既存ファイルを上書きしない）。
if ! (set -C; print_template >"$envf") 2>/dev/null; then
  err 'notify.env を作成できません（既にある可能性。上書きしません）'
  exit 1
fi
if ! chmod 600 "$envf" 2>/dev/null; then
  rm -f -- "$envf"
  err 'notify.env の権限を 600 にできません'
  exit 1
fi

info '作成しました: ~/.config/mirai-sf/notify.env（0600。雛形はコメントのみで、送信設定はまだ有効ではありません）'
info '使う方式の行をコメント解除して CHANGE_ME を置き換えたあと、scripts/ops/notify-test.sh --dry-run で確認してください'
exit 0

#!/bin/sh
# mirai-sf-onfailure@.service の MIRAI_SF_NOTIFY_CMD 用ラッパー（外部通知をメール（SMTP）にする）。
#
# なぜラッパーが要るか:
#   本文（deploy/systemd/mirai-sf-onfailure.body.sh）が notify.env から読むのは
#   MIRAI_SF_NOTIFY_CMD だけで、単位の環境変数を notify.env から作らない（source しない）。
#   unit にも EnvironmentFile= が無い。したがって MIRAI_SF_SMTP_* / MIRAI_SF_NOTIFY_MAIL_* を
#   notify-mail.mjs へ渡すには、このラッパーが notify.env を「値として」読み、環境変数にしてから
#   node を exec する。
#
# 秘密の置き場所: notify.env（0600）だけ。このファイル・unit・コマンドラインには秘密を書かない。
#
# 呼ばれ方（本文が実行。値・出力は journal に出さない。30 秒で打ち切られる）:
#   <このファイル> <unit> <result> <at>
#
# notify.env の読み方（本文の検査を通過したファイルだけが対象。ここでは再検査しない）:
#   - 1 行 1 つ `KEY=value`。空行と `#` で始まる行は無視。`export` は書かない（値になる）。
#   - 読むのは下の KEYS だけ（他の行は無視）。
#   - 値はシェルとして評価しない（`${line#*=}` で切るだけ。`$(...)` などは実行されない）。
#
# 置き場所: notify-mail.mjs は nodemailer（プロジェクトの dependencies）を使うため、
#   node_modules が解決できる位置（配備済みリリースツリーの scripts/ops/ など）に置く。
#   `$(dirname "$0")/notify-mail.mjs` を実行するので、2 つは同じディレクトリに置くこと。
#
# 終了コード: notify-mail.mjs と同じ 0=送信 OK / 1=送信失敗 / 2=設定不正（送信しない）。
#   HOME・notify.env・node・notify-mail.mjs が無い場合も 2（送信しない）。
set -u
umask 077

log() { echo "[mirai-sf-notify-mail-run] $*" >&2; }

case "${HOME:-}" in
  /*) ;;
  *)
    log 'HOME が不正なため送信しません（値は表示しません）'
    exit 2
    ;;
esac

cfg="$HOME/.config/mirai-sf/notify.env"
if [ ! -f "$cfg" ]; then
  log 'notify.env が無いため送信しません（外部送信なし）'
  exit 2
fi

while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in '' | '#'*) continue ;; esac
  key="${line%%=*}"
  value="${line#*=}"
  case "$key" in
    MIRAI_SF_NOTIFY_MAIL_TO | MIRAI_SF_NOTIFY_MAIL_FROM) ;;
    MIRAI_SF_SMTP_HOST | MIRAI_SF_SMTP_PORT | MIRAI_SF_SMTP_SECURE) ;;
    MIRAI_SF_SMTP_REQUIRE_TLS) ;;
    MIRAI_SF_SMTP_USER | MIRAI_SF_SMTP_PASS) ;;
    *) continue ;;
  esac
  # CRLF と、値を囲む引用符（本文の awk が CMD に対して行うのと同じ扱い）を落とす
  value="$(printf '%s' "$value" | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
  export "$key=$value"
done <"$cfg"

if command -v node >/dev/null 2>&1; then
  node_bin="$(command -v node)"
elif [ -x /usr/bin/node ]; then
  # systemd の user manager の既定 PATH でも見つかるが、念のため固定の位置も見る
  node_bin=/usr/bin/node
else
  log 'node が見つからないため送信しません（値は表示しません）'
  exit 2
fi

script_dir="$(dirname "$0")"
if [ ! -f "$script_dir/notify-mail.mjs" ]; then
  log 'notify-mail.mjs が同じディレクトリに無いため送信しません（値は表示しません）'
  exit 2
fi

exec "$node_bin" "$script_dir/notify-mail.mjs" "$@"

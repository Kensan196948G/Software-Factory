#!/bin/sh
# 失敗通知の送信だけを試す（設定の疎通確認。B4-4）。
#
# 何をするか:
#   ~/.config/mirai-sf/notify.env を「値として」読み（source も eval もしない）、
#   MIRAI_SF_NOTIFY_CMD に合成の引数 (test test <UTC 時刻>) を渡して送信だけを試す。
#   MIRAI_SF_NOTIFY_CMD は webhook 用ラッパー（notify-webhook-run.sh）でもメール用
#   ラッパー（notify-mail-run.sh）でもよい（ラッパーが notify.env の宛先設定を読む）。
#
# 設定の検査は本文（deploy/systemd/mirai-sf-onfailure.body.sh）と同じ条件にする:
#   - ~/.config と ~/.config/mirai-sf が本人所有・group/other に書込み不可・探索可能・symlink でない
#   - notify.env が通常ファイル・本人所有・group/other の権限ビットなし（0600）・読取可
#   「テストは通るのに本文は送らない」という誤解を避けるため。本文が正本であり、
#   本文の条件を変えたらこの検査も合わせること。
#   （このスクリプト自身は通知本文・unit・systemd を変更しない。実送信の有無だけを試す）
#
# 出力: 設定の有無と成否だけ。notify.env の値（URL・SMTP・宛先・CMD のパス）は出さない。
#       CMD の標準出力・標準エラーも捨てる（秘密が混ざり得るため。結果と終了コードだけを見る）。
#
# 使い方:
#   scripts/ops/notify-test.sh             # 実際に 1 件送る（宛先へ届く）
#   scripts/ops/notify-test.sh --dry-run   # 送らずに設定の検証だけ
#   scripts/ops/notify-test.sh --help
#
# 注意: 実送信する。webhook/メールの宛先にテスト通知が届くので、送ってよいか確認してから実行する。
#       テストの unit 名・result は合成値 `test` / `test`（at は実行時の UTC）。
#
# 終了コード: 0=送信成功（--dry-run は検証成功）/ 1=送信失敗 / 2=設定なし・不正（送信しない）
set -u
umask 077

LOG_PREFIX='[mirai-sf-notify-test]'
info() { printf '%s %s\n' "$LOG_PREFIX" "$*"; }
err() { printf '%s %s\n' "$LOG_PREFIX" "$*" >&2; }

usage() {
  printf '%s\n' \
    '使い方: notify-test.sh [--dry-run]' \
    '  (引数なし)  実際に 1 件送る（宛先へ届く）' \
    '  --dry-run   送らずに設定の検証だけ' \
    '  --help      この使い方を表示' \
    '終了コード: 0=送信成功 / 1=送信失敗 / 2=設定なし・不正（送信しない）'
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

# --- 本文と同じ設定検査（値は表示しない） ---
case "${HOME:-}" in
  /*) ;;
  *)
    err 'HOME が不正なためテストできません（設定不正）'
    exit 2
    ;;
esac
uid="$(id -u)"
home_ok="$(find "$HOME" -maxdepth 0 -type d -user "$uid" ! -perm /022 2>/dev/null)" || home_ok=""
if [ -L "$HOME" ] || [ -z "$home_ok" ]; then
  err 'HOME が本人所有のディレクトリでない・group/other に書込み可能なためテストできません（設定不正）'
  exit 2
fi
cfgroot="$HOME/.config"
cfgdir="$cfgroot/mirai-sf"
envf="$cfgdir/notify.env"
for d in "$cfgroot" "$cfgdir"; do
  if [ ! -e "$d" ] && [ ! -L "$d" ]; then
    err 'notify.env が無いためテストできません（設定なし）'
    exit 2
  fi
  dok="$(find "$d" -maxdepth 0 -type d -user "$uid" ! -perm /022 2>/dev/null)" || dok=""
  if [ -L "$d" ] || [ -z "$dok" ] || [ ! -x "$d" ]; then
    err '設定ディレクトリ（.config または .config/mirai-sf）が不正なためテストできません（設定不正。chmod 700・symlink 不可）'
    exit 2
  fi
done
if [ ! -e "$envf" ] && [ ! -L "$envf" ]; then
  err 'notify.env が無いためテストできません（設定なし）'
  exit 2
fi
if [ -L "$envf" ] || [ ! -f "$envf" ]; then
  err 'notify.env が通常ファイルではないためテストできません（設定不正。symlink・ディレクトリ等は不可）'
  exit 2
fi
own="$(find "$envf" -maxdepth 0 -user "$uid" 2>/dev/null)" || own=""
if [ -z "$own" ]; then
  err 'notify.env が本人所有ではないためテストできません（設定不正）'
  exit 2
fi
perm_bad="$(find "$envf" -maxdepth 0 -perm /077 2>/dev/null)" || perm_bad=error
if [ -n "$perm_bad" ]; then
  err 'notify.env の権限が group/other に開いているためテストできません（chmod 600。設定不正）'
  exit 2
fi
if [ ! -r "$envf" ]; then
  err 'notify.env を読めないためテストできません（設定不正）'
  exit 2
fi

# 本文と同じ読み方（最後の MIRAI_SF_NOTIFY_CMD= 行。値から " ' CR を除く）。評価はしない。
cmd="$(awk 'BEGIN { v = "" } /^MIRAI_SF_NOTIFY_CMD=/ { v = substr($0, 21) } END { gsub(/["\047\r]/, "", v); print v }' "$envf" 2>/dev/null)" || {
  err 'notify.env の読込みに失敗したためテストできません（設定不正）'
  exit 2
}
if [ -z "$cmd" ]; then
  err 'MIRAI_SF_NOTIFY_CMD が未設定のためテストできません（設定なし）'
  exit 2
fi
case "$cmd" in
  /*) ;;
  *)
    err 'MIRAI_SF_NOTIFY_CMD は絶対パスで指定してください（設定不正。値は表示しません）'
    exit 2
    ;;
esac
if [ ! -x "$cmd" ]; then
  err 'MIRAI_SF_NOTIFY_CMD を実行できません（設定不正。値は表示しません）'
  exit 2
fi

if [ "$dry_run" -eq 1 ]; then
  info 'dry-run: 設定を確認しました（送信しません。設定値は表示しません）'
  exit 0
fi

# --- 送信だけを試す（合成の unit=test / result=test / at=現在UTC） ---
ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
rc=0
timeout 30 "$cmd" test test "$ts" </dev/null >/dev/null 2>&1 || rc=$?
if [ "$rc" -eq 0 ]; then
  info '送信 OK（テスト通知を送信しました。宛先・設定値は表示しません）'
  exit 0
fi
if [ "$rc" -eq 2 ]; then
  err "送信できませんでした（通知コマンドの設定が不正: exit=$rc。値は表示しません）"
  exit 2
fi
err "送信に失敗しました（exit=$rc。値は表示しません）"
exit 1

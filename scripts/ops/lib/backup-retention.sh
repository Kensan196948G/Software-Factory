# shellcheck shell=bash
# backup.sh の保持期間の削除（世代管理）と、R2 送信マーカーの後始末。B10-6。
#
# 何をするか:
#   - 保持日数を超えた `<db>-YYYYMMDDTHHMMSSZ.(dump|manifest.tsv)` の**通常ファイル**を削除する
#     （今回作った base と、手動の dump・別 DB には触らない）。
#   - dump / manifest を消したあと、対応する `<同じ base>.dump.r2.json`（R2 送信マーカー）も、
#     **dump が存在しない**ことと**マーカーが通常ファイル（symlink 不可）**であることを確かめてから削除する。
#
# なぜマーカーも消すか:
#   offsite-r2.mjs は送信成功時に `<dump>.r2.json` を書く。従来の保持処理は `.dump` / `.manifest.tsv` だけを
#   対象にしていたため、dump を消してもマーカーが残り、件数が増え続けていた（2026-12-09 実測: prod で
#   dump 331 件に対してマーカー 920 件・孤児 597 件）。
#
# 既存の孤児マーカー（dump が既に無いもの）は、対応する dump/manifest が今回の削除対象にならない限り
# **一括削除しない**（運用判断。B10-6 では件数の実測まで）。
#
# 使い方: backup_prune_old_backups <dir> <db> <base> <retention_days>
#   結果を BACKUP_PRUNE_REMOVED_FILES / BACKUP_PRUNE_REMOVED_MARKERS に返す（0 件を含む）。
#   find/rm の失敗は backup.sh の set -e で従来どおり止まる。

backup_prune_old_backups() {
  local dir="$1" db="$2" base="$3" retention_days="$4"
  BACKUP_PRUNE_REMOVED_FILES=0
  BACKUP_PRUNE_REMOVED_MARKERS=0
  local file name stem marker stem_pattern
  stem_pattern="^${db}-[0-9]{8}T[0-9]{6}Z$"
  while IFS= read -r -d '' file; do
    rm -f -- "$file"
    BACKUP_PRUNE_REMOVED_FILES=$((BACKUP_PRUNE_REMOVED_FILES + 1))
    name="${file##*/}"
    case "$name" in
      *.manifest.tsv) stem="${name%.manifest.tsv}" ;;
      *.dump) stem="${name%.dump}" ;;
      *) continue ;;
    esac
    # この手順で作った名前だけを対象にする（find の正規表現と同じ形。二重に守る）
    [[ "$stem" =~ $stem_pattern ]] || continue
    # 今回作った base と同じものは触らない
    [[ "$stem" != "$base" ]] || continue
    # 安全: dump が無いこと（消した後・既に無い）を確かめる。symlink の dump があれば残す
    [[ -e "$dir/$stem.dump" || -L "$dir/$stem.dump" ]] && continue
    # 安全: マーカーが通常ファイルで、symlink でないこと
    marker="$dir/$stem.dump.r2.json"
    if [[ -f "$marker" && ! -L "$marker" ]]; then
      rm -f -- "$marker"
      BACKUP_PRUNE_REMOVED_MARKERS=$((BACKUP_PRUNE_REMOVED_MARKERS + 1))
    fi
  done < <(find "$dir" -maxdepth 1 -type f -regextype posix-extended \
    -regex ".*/${db}-[0-9]{8}T[0-9]{6}Z\.(dump|manifest\.tsv)" \
    -mmin +"$((retention_days * 1440))" -not -name "${base}.*" -print0)
  return 0
}

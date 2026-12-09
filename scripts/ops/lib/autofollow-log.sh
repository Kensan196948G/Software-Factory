# shellcheck shell=bash
# staging-autofollow.sh の失敗診断のための整形（副作用なし・純粋関数）。
#
# 目的（B8-3）: autofollow が失敗したとき、journal に「どの段階で落ちたか」と、release.sh 側の
# ログの**固定分類の行だけ**を残す。秘密・接続文字列・メール・URL は出さない。
#
# 方針:
#   - 失敗段階は内部の識別子から固定の日本語ラベルへ写す（自由文を組み立てない）。
#   - release ログは「固定の分類に合う行」だけを最大 AUTOFOLLOW_LOG_MAX_LINES 行。
#     1 行も合わなければ末尾の AUTOFOLLOW_LOG_FALLBACK_LINES 行（いずれも伏字処理後）。
#   - 伏字は行単位で行い、URL・メール・KEY=値（秘密系のキー）・代表的なトークン形式を置き換える。
#   - 出力は 1 行 1 件（改行区切り）。ファイル I/O は読み取りのみ。

# 既定（テスト・呼び出し側は環境変数で上書きできる）
AUTOFOLLOW_LOG_MAX_LINES="${AUTOFOLLOW_LOG_MAX_LINES:-8}"
AUTOFOLLOW_LOG_FALLBACK_LINES="${AUTOFOLLOW_LOG_FALLBACK_LINES:-3}"
AUTOFOLLOW_LOG_MAX_CHARS="${AUTOFOLLOW_LOG_MAX_CHARS:-300}"

# 失敗段階の識別子 → 固定の日本語ラベル。未知は「その他」（自由文を入れない）。
autofollow_stage_label() {
  case "${1:-}" in
    fetch) printf '%s\n' 'origin/main の取得（fetch）' ;;
    target) printf '%s\n' 'origin/main の commit 特定' ;;
    health) printf '%s\n' '/healthz の確認' ;;
    ci-gate) printf '%s\n' 'exact-main CI ゲート' ;;
    release) printf '%s\n' 'release.sh（展開・ビルド・バックアップ・migration・切替・再起動）' ;;
    release-migration) printf '%s\n' 'release.sh（破壊的 migration の判定）' ;;
    post-deploy-health) printf '%s\n' '配備後の /healthz・current の確認' ;;
    rollback) printf '%s\n' '直前のリリースへの rollback' ;;
    unexpected) printf '%s\n' '予期しない失敗（想定外のコマンド失敗）' ;;
    *) printf '%s\n' 'その他' ;;
  esac
}

# 1 行を journal に出してよい形にする（秘密・URL・メールを伏字にする）。
# 引数: <行>。出力: 整形した 1 行（空行になり得る）。
autofollow_sanitize_line() {
  local line="${1:-}" max="${AUTOFOLLOW_LOG_MAX_CHARS:-300}"
  # 制御文字を落とす（タブ 011 は残す。UTF-8 のバイトは 0x80 以上なので壊れない）
  line="$(printf '%s' "$line" | tr -d '\000-\010\013-\037\177')"
  # URL は丸ごと伏字（資格情報・クエリ・パスを含む）
  line="$(printf '%s' "$line" | sed -E 's~(https?|postgres|postgresql|redis|amqps?)://[^[:space:]"'"'"'<>~]+~[URL]~g')"
  # メールアドレス
  line="$(printf '%s' "$line" | sed -E 's#[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}#[email]#g')"
  # 秘密になり得る KEY=値（キー名は残す。値は空白までを伏字にする）
  line="$(printf '%s' "$line" | sed -E 's#(^|[^A-Za-z0-9_])([A-Za-z0-9_]*(PASSWORD|PASSWD|TOKEN|SECRET|CREDENTIAL|DATABASE_URL|PGPASSWORD)[A-Za-z0-9_]*)=[^[:space:]]+#\1\2=[redacted]#gI')"
  # 代表的なトークン形式
  line="$(printf '%s' "$line" | sed -E 's#(gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|xox[abp]-[A-Za-z0-9-]{10,})#[token]#g')"
  line="$(printf '%s' "$line" | sed -E 's#(Bearer[[:space:]]+)[A-Za-z0-9._~+/=-]{8,}#\1[token]#gI')"
  # 素の資格情報（user:pass@host。メールの伏字より後に行う）
  line="$(printf '%s' "$line" | sed -E 's#[A-Za-z0-9._%+-]+:[^[:space:]@]+@[A-Za-z0-9.-]+#[credentials]#g')"
  # 前後の空白を落とし、長すぎる行は切る（出力の肥大を防ぐ）
  line="$(printf '%s' "$line" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  if ((${#line} > max)); then
    line="${line:0:max}"
  fi
  printf '%s\n' "$line"
}

# 失敗の手がかりになる行か（固定の分類だけ。自由文の判定はしない）。
autofollow_is_diagnostic_line() {
  case "${1:-}" in
    *リリース失敗* | *失敗* | *エラー* | *できません* | *中止* | *NG* | *戻し* | *migration* | *healthz* | *CI\ ゲート* | *破壊的*) return 0 ;;
    *) return 1 ;;
  esac
}

# release ログから、固定分類の行（伏字済み）だけを最大 N 行返す。
# 1 行も合わなければ、末尾の数行（伏字済み）を返す。引数: <ログファイル>。
autofollow_release_diagnostic_lines() {
  local file="${1:-}" max="${AUTOFOLLOW_LOG_MAX_LINES:-8}" fallback="${AUTOFOLLOW_LOG_FALLBACK_LINES:-3}"
  local line clean
  local -a picked=() tail_lines=()
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    # 空白だけの行は捨てる
    [[ -n "${line//[[:space:]]/}" ]] || continue
    clean="$(autofollow_sanitize_line "$line")"
    [[ -n "$clean" ]] || continue
    # 末尾（フォールバック）用のリングバッファ
    tail_lines+=("$clean")
    if ((${#tail_lines[@]} > fallback)); then
      tail_lines=("${tail_lines[@]:1}")
    fi
    if ((${#picked[@]} < max)) && autofollow_is_diagnostic_line "$clean"; then
      picked+=("$clean")
    fi
  done <"$file"
  if ((${#picked[@]} > 0)); then
    printf '%s\n' "${picked[@]}"
  elif ((${#tail_lines[@]} > 0)); then
    printf '%s\n' "${tail_lines[@]}"
  fi
}

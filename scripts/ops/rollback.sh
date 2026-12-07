#!/usr/bin/env bash
# 展開済みのリリースへ切り替える。DB は戻さない（migration は additive のみ）。
#
#   scripts/ops/rollback.sh [--dry-run | --check-only] <commit-sha>
#
# --check-only は切戻し先リリースが揃っているかだけを検査し、current・サービス・DB を
# 変更しない（node_modules / dist/api/server.js / release.env / .release-complete の存在と、
# release.env の COMMIT_SHA がリリース名と一致するか）。再起動フック・設定ファイル・node は
# 要求しない（何も変更しないため）。検査は read-only で、失敗しても既存の状態は変わらない。
#
# 環境変数: MIRAI_SF_HOME / MIRAI_SF_HEALTH_URL / MIRAI_SF_RESTART_HOOK（release.sh と同じ）
# 終了コード: 0=成功（--check-only は切戻し可能）/ 1=失敗（切替前、または元のリリースへ戻した。
#             --check-only は切戻し不可）/ 2=戻せなかった
set -euo pipefail
umask 077

# shellcheck source=scripts/ops/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

# 切戻し先リリースの実体を、何も変更せずに検査する（--check-only）。
# 戻り値: 0=切戻し可能 / 1=不可（理由を log へ出す。秘密値は出さない）
ops_check_rollback_ready() {
  local sha_arg="$1" matches=() sha rel rc=0 recorded
  shopt -s nullglob
  matches=("$OPS_HOME/releases/$sha_arg"*)
  shopt -u nullglob
  if [[ "${#matches[@]}" != 1 ]]; then
    log "[check] NG: リリースを1つに特定できません: $sha_arg（候補 ${#matches[@]} 件。$OPS_HOME/releases/）"
    return 1
  fi
  rel="${matches[0]}"
  if [[ ! -d "$rel" ]]; then
    log "[check] NG: リリースがディレクトリではありません: $rel"
    return 1
  fi
  sha="$(basename "$rel")"
  if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    log "[check] NG: リリース名が 40 桁の commit SHA ではありません: $sha"
    return 1
  fi
  log "[check] 切戻し先: $sha（$rel）"

  if [[ -f "$rel/.release-complete" ]]; then
    log "[check] OK: .release-complete"
  else
    log "[check] NG: .release-complete がありません（展開が完了していないリリース）"
    rc=1
  fi
  if [[ -f "$rel/release.env" ]]; then
    log "[check] OK: release.env"
    recorded="$(sed -n 's/^COMMIT_SHA=//p' "$rel/release.env" | head -n 1)"
    if [[ "$recorded" == "$sha" ]]; then
      log "[check] OK: release.env の COMMIT_SHA が一致"
    else
      log "[check] NG: release.env の COMMIT_SHA=${recorded:-（なし）} が $sha と一致しません（healthz の commit 照合で戻せない）"
      rc=1
    fi
  else
    log "[check] NG: release.env がありません"
    rc=1
  fi
  if [[ -d "$rel/node_modules" ]]; then
    log "[check] OK: node_modules"
  else
    log "[check] NG: node_modules がありません（依存が入っていない）"
    rc=1
  fi
  if [[ -f "$rel/dist/api/server.js" ]]; then
    log "[check] OK: dist/api/server.js"
  else
    log "[check] NG: dist/api/server.js がありません（ビルドされていない）"
    rc=1
  fi

  if [[ "$rc" == 0 ]]; then
    log "[check] 切戻し可能: $sha（current: $(ops_current_sha) / 検査のみ・何も変更していません）"
  else
    log "[check] 切戻し不可: $sha（何も変更していません）"
  fi
  return "$rc"
}

dry_run=0
check_only=0
sha_arg=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --check-only) check_only=1 ;;
    -*) die "不明なオプション: $arg" ;;
    *)
      [[ -z "$sha_arg" ]] || die "commit SHA は1つだけ指定してください"
      sha_arg="$arg"
      ;;
  esac
done
[[ "$sha_arg" =~ ^[0-9a-f]{7,40}$ ]] || die "使い方: rollback.sh [--dry-run | --check-only] <commit-sha（16進7〜40桁）>"
if [[ "$check_only" == 1 && "$dry_run" == 1 ]]; then
  die "--check-only と --dry-run は同時に指定できません"
fi

# 検査のみ。node・再起動フック・設定ファイル・ロックは不要で、current も触らない
if [[ "$check_only" == 1 ]]; then
  check_rc=0
  ops_check_rollback_ready "$sha_arg" || check_rc=$?
  exit "$check_rc"
fi

ops_use_node
ops_guard_overrides 0 "$dry_run"

shopt -s nullglob
matches=("$OPS_HOME/releases/$sha_arg"*)
shopt -u nullglob
[[ "${#matches[@]}" == 1 ]] || die "リリースを1つに特定できません: $sha_arg（候補 ${#matches[@]} 件）"
sha="$(basename "${matches[0]}")"
ops_assert_sha "$sha"
[[ -f "${matches[0]}/.release-complete" && -f "${matches[0]}/release.env" ]] || die "展開が完了していないリリースです: $sha"

current="$(ops_current_sha)"
if [[ "$dry_run" == 1 ]]; then
  log "[dry-run] current: ${current:-（なし）} → $sha（DB は戻しません）"
  exit 0
fi
[[ "$current" != "$sha" ]] || die "既に current です: $sha"

if [[ -z "${MIRAI_SF_RESTART_HOOK:-}" ]] && ! ops_unit_uses_current; then
  die "$OPS_API_UNIT が current を参照していません（docs/deployment.md）"
fi

ops_lock_ops

code=0
ops_switch_and_verify "$sha" || code=$?
if [[ "$code" != 0 ]]; then
  log "rollback 失敗: $sha"
  exit "$code"
fi
# worker も同じリリースへ戻す（動いているときだけ）
if [[ -z "${MIRAI_SF_RESTART_HOOK:-}" ]] && [[ "$OPS_WORKER_UNIT" != none ]] && systemctl --user is-active --quiet "$OPS_WORKER_UNIT"; then
  systemctl --user restart "$OPS_WORKER_UNIT" || log "注意: worker の再起動に失敗しました"
fi
log "rollback 完了: $sha（DB は戻していません）"

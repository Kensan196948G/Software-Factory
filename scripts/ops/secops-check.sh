#!/usr/bin/env bash
# SecOps の定期チェック（秘密情報スキャン + 依存脆弱性）。
#
# 目的: CI でしか回っていない検査を、ホスト上でも定期実行して記録する。
# 出力は ASCII（端末の文字コードに依存しない）。失敗は exit 1 で systemd の
# failed として残し、OnFailure で通知する。
#
#   bash scripts/ops/secops-check.sh
#   bash scripts/ops/secops-check.sh --json
set -euo pipefail
umask 077

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
state_dir="${MIRAI_SF_SECOPS_STATE_DIR:-$HOME/.local/state/mirai-sf}"
state="$state_dir/secops.json"
mkdir -p "$state_dir"
cd "$repo"

status=0
secret_ok=false
secret_detail=""

if command -v node >/dev/null 2>&1 && [[ -f scripts/secret-scan.mjs ]]; then
  if out="$(node scripts/secret-scan.mjs 2>&1)"; then
    secret_ok=true
    secret_detail="$(printf '%s' "$out" | tail -n 1)"
  else
    status=1
    secret_detail="$(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"
  fi
else
  status=1
  secret_detail="secret-scan unavailable"
fi

critical=0
high=0
moderate=0
audit_detail=""
if audit_json="$(pnpm audit --json 2>/dev/null)"; then
  counts="$(printf '%s' "$audit_json" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try{const j=JSON.parse(s);const m=j.metadata?.vulnerabilities??{};console.log([m.critical||0,m.high||0,m.moderate||0].join(" "))}
  catch{console.log("0 0 0")}
})')"
  read -r critical high moderate <<<"$counts"
  if [[ "$critical" -gt 0 || "$high" -gt 0 ]]; then status=1; fi
  audit_detail="critical=$critical high=$high moderate=$moderate"
else
  # レジストリへ到達できない環境（proxy 無しの systemd 等）では判定しない。
  # 依存監査の正規ゲートは CI（quality）であり、ここはベストエフォート。
  audit_detail="unavailable (registry unreachable)"
fi

at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
node -e '
const fs=require("node:fs");
const [state, at, secretOk, secretDetail, auditDetail, status] = process.argv.slice(1);
const data = {
  checkedAt: at,
  secretScan: { ok: secretOk === "true", detail: secretDetail },
  dependencyAudit: auditDetail,
  ok: status === "0",
};
fs.writeFileSync(state, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
' "$state" "$at" "$secret_ok" "$secret_detail" "$audit_detail" "$status" || true

if [[ "${1:-}" == "--json" ]]; then
  cat "$state"
  exit "$status"
fi

echo "secops: at=$at"
echo "  secret-scan: $([[ "$secret_ok" == true ]] && echo OK || echo NG) ${secret_detail}"
echo "  dependencies: ${audit_detail}"
if [[ "$status" -eq 0 ]]; then echo "  result: OK"; else echo "  result: NG"; fi
exit "$status"

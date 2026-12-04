#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
namespace=${SMOKE_NAMESPACE:-traincloud}
evidence=${SMOKE_EVIDENCE_DIR:-"$root/.smoke-results/platform-$(date -u +%Y%m%dT%H%M%SZ)-$$"}
kubectl_args=()
if [[ -n ${KUBE_CONTEXT:-} ]]; then
  kubectl_args+=(--context "$KUBE_CONTEXT")
fi

k() { kubectl "${kubectl_args[@]}" "$@"; }

save_evidence() {
  status=$?
  trap - EXIT
  k --request-timeout=15s get nodes -o wide > "$evidence/nodes.txt" 2>&1 || true
  k --request-timeout=15s -n "$namespace" get pvc,job,pod -o wide > "$evidence/workloads.txt" 2>&1 || true
  k --request-timeout=15s -n "$namespace" get events --sort-by=.metadata.creationTimestamp \
    > "$evidence/events.txt" 2>&1 || true
  printf 'Evidence: %s\n' "$evidence"
  exit "$status"
}

mkdir -p -- "$evidence"
trap save_evidence EXIT
k --request-timeout=15s config view --minify -o 'jsonpath={.current-context}' > "$evidence/context.txt"
k -n "$namespace" rollout status deployment/traincloud-api deployment/traincloud-controller --timeout=90s
k -n "$namespace" exec -i deployment/traincloud-api -- python - "$@" \
  < "$root/tests/verify_k8s_training.py" 2>&1 | tee "$evidence/training.log"

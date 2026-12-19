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
  if [[ -n ${forward_pid:-} ]]; then
    kill "$forward_pid" 2>/dev/null || true
    wait "$forward_pid" 2>/dev/null || true
  fi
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
if [[ -z ${GPU_RESOURCE:-} ]]; then
  GPU_RESOURCE=$(k --request-timeout=10s -n "$namespace" get configmap traincloud-execution \
    -o 'jsonpath={.data.GPU_RESOURCE}' 2>/dev/null) || GPU_RESOURCE=nvidia.com/gpu
fi
export GPU_RESOURCE=${GPU_RESOURCE:-nvidia.com/gpu}
kubectl "${kubectl_args[@]}" -n "$namespace" port-forward --address 127.0.0.1 svc/traincloud-api :8000 \
  > "$evidence/port-forward.log" 2>&1 &
forward_pid=$!
port=
for ((attempt=0; attempt<30; attempt++)); do
  port=$(sed -nE 's/^Forwarding from 127\.0\.0\.1:([0-9]+) -> 8000.*/\1/p' "$evidence/port-forward.log")
  [[ -n $port ]] && break
  kill -0 "$forward_pid" 2>/dev/null || break
  sleep 1
done
if [[ -z $port ]]; then
  cat "$evidence/port-forward.log" >&2
  exit 1
fi
"${SMOKE_PYTHON:-python3}" "$root/tests/verify_k8s_training.py" "http://127.0.0.1:$port" "$@" \
  2>&1 | tee "$evidence/training.log"

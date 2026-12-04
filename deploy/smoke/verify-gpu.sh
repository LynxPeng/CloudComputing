#!/usr/bin/env bash
set -euo pipefail

directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
namespace=${SMOKE_NAMESPACE:-traincloud-smoke}
volume=${SMOKE_VOLUME:-training-checkpoints}
storage_class=${STORAGE_CLASS:-}
access_mode=${STORAGE_ACCESS_MODE:-ReadWriteOnce}
gpu_resource=${GPU_RESOURCE:-nvidia.com/gpu.shared}
runtime_class=${RUNTIME_CLASS:-}
image=${TRAINING_IMAGE:-pytorch/pytorch:2.10.0-cuda13.0-cudnn9-runtime}
program=${SMOKE_PROGRAM:-$directory/train.py}
gate_seconds=${SMOKE_GATE_SECONDS:-900}
prefix=gpu-$(date +%s)-$$
evidence=${SMOKE_EVIDENCE_DIR:-./.smoke-results/$prefix}

for item in "$namespace" "$volume" "$storage_class" "$runtime_class" "$gpu_resource" "$image"; do
  if [[ ! $item =~ ^[A-Za-z0-9_.:/@-]*$ ]]; then
    echo "Invalid character in Kubernetes setting: $item" >&2
    exit 2
  fi
done
[[ $access_mode == ReadWriteOnce || $access_mode == ReadWriteMany ]]
[[ $gate_seconds =~ ^[1-9][0-9]*$ ]]
test -r "$program"
command -v kubectl >/dev/null
command -v grep >/dev/null

cluster() { kubectl --request-timeout=25s "$@"; }
k() { cluster -n "$namespace" "$@"; }
save_diagnostics() {
  k get job,pod,pvc -o wide > "$evidence/resources.txt" || true
  k get events --sort-by=.metadata.creationTimestamp > "$evidence/events.txt" || true
  for suffix in probe a b c; do
    k logs "job/$prefix-$suffix" > "$evidence/$suffix.log" 2>/dev/null || true
  done
}
mkdir -p -- "$evidence"
trap 'status=$?; save_diagnostics; echo "Evidence: $evidence"; exit "$status"' EXIT

cluster get namespace "$namespace" >/dev/null 2>&1 || cluster create namespace "$namespace"
k create configmap "$prefix" --from-file="train.py=$program"

storage_line=''
if [[ -n $storage_class ]]; then storage_line="  storageClassName: $storage_class"; fi
if ! k get pvc "$volume" >/dev/null 2>&1; then
  cat <<EOF | k create -f -
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: $volume
spec:
  accessModes: [$access_mode]
$storage_line
  resources:
    requests:
      storage: 2Gi
EOF
fi

runtime_line=''
if [[ -n $runtime_class ]]; then runtime_line="      runtimeClassName: $runtime_class"; fi
submit() {
  local suffix=$1 hold=$2 parent=$3
  cat <<EOF | k create -f -
apiVersion: batch/v1
kind: Job
metadata:
  name: $prefix-$suffix
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 2400
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
$runtime_line
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        seccompProfile: {type: RuntimeDefault}
      containers:
        - name: train
          image: $image
          command: [python, -u, /smoke/train.py]
          args: [--run, $prefix-$suffix, --hold, "$hold", --parent, "$parent"]
          env:
            - {name: PYTHONDONTWRITEBYTECODE, value: "1"}
            - {name: LOGNAME, value: traincloud}
            - {name: HOME, value: /tmp}
            - {name: TORCHINDUCTOR_CACHE_DIR, value: /tmp/torchinductor}
            - {name: SMOKE_GATE_SECONDS, value: "$gate_seconds"}
          securityContext:
            allowPrivilegeEscalation: false
            capabilities: {drop: [ALL]}
          resources:
            requests: {cpu: 250m, memory: 512Mi}
            limits:
              memory: 2Gi
              $gpu_resource: 1
          volumeMounts:
            - {name: code, mountPath: /smoke, readOnly: true}
            - {name: artifacts, mountPath: /artifacts}
      volumes:
        - name: code
          configMap: {name: $prefix}
        - name: artifacts
          persistentVolumeClaim: {claimName: $volume}
EOF
}

completed() {
  local end=$((SECONDS + ${SMOKE_COMPLETION_TIMEOUT:-900}))
  local state
  until (( SECONDS >= end )); do
    state=$(k get job "$1" -o 'jsonpath={.status.conditions[?(@.status=="True")].type}')
    [[ $state != *Failed* ]] || { k describe job "$1" >&2; return 1; }
    [[ $state != *Complete* ]] || return 0
    sleep 3
  done
  echo "Timed out waiting for $1" >&2
  return 1
}

step() {
  local log
  log=$(k logs "job/$prefix-$1" 2>/dev/null) || { echo 0; return; }
  awk '/^STEP / {step=$2} END {print step+0}' <<< "$log"
}
wait_for_steps() {
  local a=$1 b=$2 end=$((SECONDS + 180))
  until (( SECONDS >= end )); do
    if (( $(step a || echo 0) > a && $(step b || echo 0) > b )); then return 0; fi
    sleep 3
  done
  echo 'Both independent jobs must advance their training steps.' >&2
  return 1
}

submit probe no ''
completed "$prefix-probe"
k logs "job/$prefix-probe" | tee "$evidence/probe.log"
grep -q '^CHECKPOINT_OK' "$evidence/probe.log"

submit a yes ''
submit b yes ''
wait_for_steps 0 0
submit c no "$prefix-a"

queued=no
queue_deadline=$((SECONDS + 120))
until (( SECONDS >= queue_deadline )); do
  reason=$(k get pod -l "job-name=$prefix-c" -o 'jsonpath={.items[0].status.conditions[?(@.type=="PodScheduled")].message}' 2>/dev/null || true)
  if [[ $reason == *"Insufficient $gpu_resource"* ]]; then
    printf '%s\n' "$reason" | tee "$evidence/queue.txt"
    queued=yes
    break
  fi
  sleep 2
done
[[ $queued == yes ]] || { echo 'Third job did not report insufficient GPU capacity.' >&2; exit 1; }

a_start=$(step a)
b_start=$(step b)
wait_for_steps "$a_start" "$b_start"
printf 'a %s → %s\nb %s → %s\n' "$a_start" "$(step a)" "$b_start" "$(step b)" | tee "$evidence/overlap.txt"

k exec "job/$prefix-a" -- touch "/artifacts/$prefix-a/release"
completed "$prefix-a"
completed "$prefix-c"
k logs "job/$prefix-c" | tee "$evidence/c.log"
grep -q '^PARENT_RESTORED' "$evidence/c.log"
grep -q '^CHECKPOINT_OK' "$evidence/c.log"
k exec "job/$prefix-b" -- touch "/artifacts/$prefix-b/release"
completed "$prefix-b"
echo 'PASS: CUDA training, double progress, GPU scheduling, and persisted checkpoint reload.'

#!/usr/bin/env bash
# Local WSL adapter; publish hardware readings without exposing host commands in the API.
set -uo pipefail
snapshot=$(mktemp)
trap 'rm -f "$snapshot"' EXIT
node=$(hostname | tr '[:upper:]' '[:lower:]')
cpu=$(awk -F ': ' '/model name/ {print $2; exit}' /proc/cpuinfo)
while true; do
  timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if /usr/lib/wsl/lib/nvidia-smi --query-gpu=name,uuid,memory.total,memory.used,utilization.gpu,temperature.gpu --format=csv,noheader,nounits |
    awk -F ', ' -v node="$node" -v cpu="$cpu" -v stamp="$timestamp" '
    function esc(v) {gsub(/\\/,"\\\\",v); gsub(/"/,"\\\"",v); return v}
    function num(v) {return v ~ /^[0-9]+([.][0-9]+)?$/ ? v : "null"}
    BEGIN {printf "{\"updated_at\":\"%s\",\"nodes\":[{\"name\":\"%s\",\"cpu_model\":\"%s\",\"gpus\":[",stamp,esc(node),esc(cpu)}
    {if(NR>1) printf ","; printf "{\"name\":\"%s\",\"uuid\":\"%s\",\"memory_total\":%.0f,\"memory_used\":%.0f,\"utilization\":%s,\"temperature\":%s}",esc($1),esc($2),$3*1048576,$4*1048576,num($5),num($6)}
    END {print "]}]}"}' > "$snapshot"; then
    k3s kubectl -n traincloud create configmap traincloud-hardware --from-file=snapshot="$snapshot" --dry-run=client -o json |
      k3s kubectl -n traincloud apply -f - >/dev/null || true
  fi
  sleep 15
done

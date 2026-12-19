#!/usr/bin/env bash
set -euo pipefail
systemctl start k3s
collector="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/hardware-collector.sh"
if ! systemctl is-active --quiet traincloud-hardware-collector; then
  systemctl reset-failed traincloud-hardware-collector 2>/dev/null || true
  systemd-run --unit=traincloud-hardware-collector --collect --property=Restart=always --property=RestartSec=5 /bin/bash "$collector"
fi
k3s kubectl -n traincloud wait --for=condition=Available deployment/traincloud-api deployment/traincloud-controller deployment/traincloud-web deployment/traincloud-mlflow --timeout=60s
for entry in 'web 18089 8080' 'api 18088 8000'; do
  read -r service local_port service_port <<< "$entry"
  unit="traincloud-${service}-forward"
  if ! systemctl is-active --quiet "$unit"; then
    systemctl reset-failed "$unit" 2>/dev/null || true
    systemd-run --unit="$unit" --collect --property=Restart=always --property=RestartSec=3 /usr/local/bin/k3s kubectl -n traincloud port-forward "svc/traincloud-${service}" "${local_port}:${service_port}" --address=127.0.0.1
  fi
done

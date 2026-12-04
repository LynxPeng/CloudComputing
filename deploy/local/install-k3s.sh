#!/usr/bin/env bash
set -euo pipefail

# Run as root in the dedicated Linux/WSL distribution for the local demo.
if (( EUID != 0 )); then
  echo 'Run this script as root in the local Linux distribution.' >&2
  exit 1
fi

version=${K3S_VERSION:-v1.37.3+k3s1}
if [[ ! $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+\+k3s[0-9]+$ ]]; then
  echo 'K3S_VERSION must be a pinned K3s release tag.' >&2
  exit 1
fi

if [[ -e /etc/systemd/system/k3s.service || -e /etc/rancher/k3s/k3s.yaml ]]; then
  echo 'A K3s installation already exists. Use its kubeconfig or manage it separately.' >&2
  exit 1
fi

installer=$(mktemp)
trap 'rm -f "$installer"' EXIT
curl --fail --silent --show-error --location --retry 2 --connect-timeout 15 \
  --max-time 45 "https://raw.githubusercontent.com/k3s-io/k3s/$version/install.sh" -o "$installer"
INSTALL_K3S_VERSION="$version" INSTALL_K3S_SKIP_START=true \
  INSTALL_K3S_EXEC='server --disable=traefik --disable=servicelb --write-kubeconfig-mode=600' \
  sh "$installer"

#!/bin/sh
# Run once in the target cluster. Refuse to overwrite either half of a credential pair.
set -eu
umask 077
kubectl create namespace traincloud-redis --dry-run=client -o yaml | kubectl apply -f -
if kubectl -n traincloud get secret traincloud-cache >/dev/null 2>&1 ||
   kubectl -n traincloud-redis get secret cache-credentials >/dev/null 2>&1; then
    echo 'Existing Redis credentials. Check both secrets before continuing.' >&2
    exit 1
fi
internal=$(openssl rand -hex 32)
client=$(openssl rand -hex 32)
printf 'INTERNAL=%s\nCLIENT=%s\n' "$internal" "$client" |
    kubectl -n traincloud-redis create secret generic cache-credentials --from-env-file=/dev/stdin
printf 'REDIS_PASSWORD=%s\n' "$client" |
    kubectl -n traincloud create secret generic traincloud-cache --from-env-file=/dev/stdin

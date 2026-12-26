#!/bin/sh
set -eu
umask 077
db() {
    kubectl -n traincloud exec -i sts/traincloud-postgres -- sh -ec 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At'
}
if ! kubectl -n traincloud-stream get secret stream-db >/dev/null 2>&1; then
    pass=$(openssl rand -hex 32)
    name=$(db <<'SQL'
SELECT current_database();
SQL
)
    db <<SQL
CREATE ROLE tc_stream LOGIN PASSWORD '$pass';
SQL
    printf 'STREAM_DB_PASSWORD=%s\nSTREAM_DB_NAME=%s\n' "$pass" "$name" |
        kubectl -n traincloud-stream create secret generic stream-db --from-env-file=/dev/stdin
fi
db < traincloud/stream.sql
db < deploy/stream/enable.sql

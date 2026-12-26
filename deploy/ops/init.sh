#!/bin/sh
set -eu
umask 077
db() {
    kubectl -n traincloud exec -i sts/traincloud-postgres -- sh -ec 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At'
}
db < traincloud/stream.sql
db < traincloud/operations.sql
if ! kubectl -n traincloud-stream get secret ops-db >/dev/null 2>&1; then
    pass=$(openssl rand -hex 32)
    name=$(echo 'SELECT current_database();' | db)
    db <<SQL
CREATE ROLE tc_ops LOGIN PASSWORD '$pass';
SQL
    printf 'PGPASSWORD=%s\nPGDATABASE=%s\n' "$pass" "$name" |
        kubectl -n traincloud-stream create secret generic ops-db --from-env-file=/dev/stdin
fi
db <<'SQL'
GRANT SELECT ON stream_gate TO tc_stream;
GRANT SELECT ON ops_busy TO tc_ops;
GRANT SELECT,INSERT,UPDATE ON ops_reading TO tc_ops;
GRANT SELECT(id,component,action,expected,created_at,state),UPDATE(state,result,finished_at) ON ops_request TO tc_ops;
SQL

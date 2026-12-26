CREATE TABLE IF NOT EXISTS ops_reading (
    component TEXT PRIMARY KEY,
    sampled_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    value JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS ops_request (
    id UUID PRIMARY KEY,
    actor UUID NOT NULL,
    actor_name TEXT NOT NULL,
    component TEXT NOT NULL,
    action TEXT NOT NULL,
    expected TEXT NOT NULL,
    reason TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed','unknown')),
    result TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    finished_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS ops_serial ON ops_request ((true)) WHERE state IN ('queued','running');
CREATE INDEX IF NOT EXISTS ops_history ON ops_request (created_at DESC);
CREATE OR REPLACE VIEW ops_busy AS
    SELECT count(*) AS active FROM run WHERE status IN ('submitted','pending','running','canceling');

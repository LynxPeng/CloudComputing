-- Streaming is opt-in. The trigger and the collector serialize each attempt on its cursor.
CREATE TABLE IF NOT EXISTS stream_cursor (
    run_id UUID REFERENCES run(id) ON DELETE CASCADE,
    attempt INTEGER,
    metric_pos BIGINT NOT NULL DEFAULT 0,
    log_pos BIGINT NOT NULL DEFAULT 0,
    sampled_at TIMESTAMPTZ,
    done BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY(run_id, attempt)
);
CREATE INDEX IF NOT EXISTS stream_active ON stream_cursor(sampled_at) WHERE NOT done;

CREATE TABLE IF NOT EXISTS stream_outbox (
    id BIGSERIAL PRIMARY KEY,
    run_id UUID NOT NULL,
    attempt INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload JSONB NOT NULL,
    emitted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    published BOOLEAN NOT NULL DEFAULT false,
    FOREIGN KEY (run_id, attempt) REFERENCES stream_cursor ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS stream_pending ON stream_outbox(id) WHERE NOT published;
CREATE INDEX IF NOT EXISTS stream_history ON stream_outbox(run_id, attempt, id);
CREATE TABLE IF NOT EXISTS stream_result (
    id BIGINT PRIMARY KEY REFERENCES stream_outbox ON DELETE CASCADE,
    analysis JSONB NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS stream_gate (
    id BOOLEAN PRIMARY KEY CHECK (id),
    paused_until TIMESTAMPTZ NOT NULL
);

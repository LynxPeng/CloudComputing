CREATE TABLE IF NOT EXISTS pipeline (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS run (
    id UUID PRIMARY KEY,
    pipeline_id UUID NOT NULL REFERENCES pipeline(id),
    position INTEGER NOT NULL CHECK (position >= 0),
    stage TEXT NOT NULL CHECK (stage IN (
        'prepare-data', 'prepare-model', 'pretrain', 'continue-pretrain', 'sft', 'grpo', 'evaluate'
    )),
    config JSONB NOT NULL CHECK (jsonb_typeof(config) = 'object'),
    status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN (
        'waiting', 'submitted', 'pending', 'running', 'succeeded', 'failed', 'canceling', 'canceled', 'blocked'
    )),
    attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt > 0),
    job_uid TEXT,
    message TEXT,
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (pipeline_id, position)
);

CREATE INDEX IF NOT EXISTS run_by_status ON run (status, created_at);

ALTER TABLE run ADD COLUMN IF NOT EXISTS resume_checkpoint TEXT;

CREATE TABLE IF NOT EXISTS run_attempt (
    run_id UUID NOT NULL REFERENCES run(id),
    attempt INTEGER NOT NULL,
    status TEXT NOT NULL,
    job_uid TEXT,
    message TEXT,
    result JSONB,
    finished_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, attempt)
);

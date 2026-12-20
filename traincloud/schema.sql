CREATE TABLE IF NOT EXISTS app_account (
    id UUID PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Existing accounts keep their IDs and passwords until an operator binds an email.
ALTER TABLE app_account ADD COLUMN IF NOT EXISTS email TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS app_account_email ON app_account (lower(email));

-- A pending registration has no privileges and cannot own assets.
CREATE TABLE IF NOT EXISTS auth_email_link (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    username TEXT UNIQUE,
    account_id UUID UNIQUE REFERENCES app_account(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (clock_timestamp() + interval '30 minutes'),
    CHECK ((account_id IS NULL) <> (username IS NULL))
);
-- Only new registrations carry a password hash. Email changes keep this NULL.
ALTER TABLE auth_email_link ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE auth_email_link ADD COLUMN IF NOT EXISTS resend_hash TEXT;
CREATE INDEX IF NOT EXISTS auth_email_link_expiry ON auth_email_link (expires_at);

CREATE TABLE IF NOT EXISTS auth_used_captcha (
    nonce TEXT PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_used_captcha_expiry ON auth_used_captcha (expires_at);

CREATE TABLE IF NOT EXISTS auth_mail_send (
    id UUID PRIMARY KEY,
    recipient_hash TEXT NOT NULL,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS auth_mail_recipient ON auth_mail_send (recipient_hash, sent_at);
CREATE INDEX IF NOT EXISTS auth_mail_time ON auth_mail_send (sent_at);

CREATE TABLE IF NOT EXISTS auth_session (
    token_hash TEXT PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS auth_session_by_expiry ON auth_session (expires_at);

CREATE TABLE IF NOT EXISTS auth_login_window (
    username TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS auth_login_window_by_expiry ON auth_login_window (expires_at);

CREATE TABLE IF NOT EXISTS uploaded_asset (
    kind TEXT NOT NULL CHECK (kind IN ('dataset', 'model')),
    id UUID NOT NULL,
    owner_id UUID NOT NULL REFERENCES app_account(id),
    PRIMARY KEY (kind, id)
);

CREATE TABLE IF NOT EXISTS pipeline (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE pipeline ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES app_account(id);
ALTER TABLE pipeline ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'workflow' CHECK (mode IN ('workflow', 'queue'));
CREATE INDEX IF NOT EXISTS pipeline_by_owner ON pipeline (owner_id, created_at DESC, id DESC);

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

ALTER TABLE run DROP CONSTRAINT IF EXISTS run_stage_check;
ALTER TABLE run ADD CONSTRAINT run_stage_check CHECK (stage IN (
    'prepare-data', 'prepare-model', 'pretrain', 'continue-pretrain', 'sft', 'grpo', 'evaluate',
    'import-model', 'import-dataset'
));

ALTER TABLE run ADD COLUMN IF NOT EXISTS resume_checkpoint TEXT;
ALTER TABLE run ADD COLUMN IF NOT EXISTS container_profile JSONB;
ALTER TABLE run ALTER COLUMN pipeline_id DROP NOT NULL;
ALTER TABLE run ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES app_account(id);
ALTER TABLE run ADD COLUMN IF NOT EXISTS publish_checkpoints BOOLEAN NOT NULL DEFAULT false;
UPDATE run SET owner_id = pipeline.owner_id FROM pipeline
WHERE run.pipeline_id = pipeline.id AND run.owner_id IS NULL AND pipeline.owner_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS run_by_owner ON run (owner_id, created_at DESC, id DESC);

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

ALTER TABLE run_attempt ADD COLUMN IF NOT EXISTS resume_checkpoint TEXT;

CREATE TABLE IF NOT EXISTS asset (
    id UUID PRIMARY KEY,
    owner_id UUID REFERENCES app_account(id),
    kind TEXT NOT NULL CHECK (kind IN ('dataset', 'model', 'report')),
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS asset_by_owner ON asset (owner_id, created_at DESC, id DESC);

ALTER TABLE run ADD COLUMN IF NOT EXISTS output_asset_id UUID REFERENCES asset(id);

CREATE TABLE IF NOT EXISTS asset_version (
    id UUID PRIMARY KEY,
    asset_id UUID NOT NULL REFERENCES asset(id),
    version INTEGER NOT NULL CHECK (version > 0),
    format TEXT NOT NULL CHECK (format IN ('raw_dataset', 'prepared_dataset', 'model_config', 'model', 'checkpoint', 'report')),
    storage_path TEXT NOT NULL,
    source_run_id UUID REFERENCES run(id),
    source_attempt INTEGER CHECK (source_attempt > 0),
    step INTEGER CHECK (step >= 0),
    metadata JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (asset_id, version),
    CHECK ((source_run_id IS NULL) = (source_attempt IS NULL))
);

CREATE INDEX IF NOT EXISTS asset_version_by_run ON asset_version (source_run_id, source_attempt, format);

CREATE TABLE IF NOT EXISTS run_asset_input (
    run_id UUID NOT NULL REFERENCES run(id),
    slot TEXT NOT NULL CHECK (slot IN ('source', 'dataset', 'model', 'baseline', 'resume')),
    version_id UUID NOT NULL REFERENCES asset_version(id),
    PRIMARY KEY (run_id, slot)
);

CREATE INDEX IF NOT EXISTS run_asset_input_by_version ON run_asset_input (version_id, run_id);

CREATE TABLE IF NOT EXISTS run_task_input (
    run_id UUID NOT NULL REFERENCES run(id),
    slot TEXT NOT NULL CHECK (slot IN ('source', 'dataset', 'model', 'baseline')),
    source_run_id UUID NOT NULL REFERENCES run(id),
    CHECK (source_run_id <> run_id),
    PRIMARY KEY (run_id, slot)
);

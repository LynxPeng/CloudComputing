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

CREATE TABLE IF NOT EXISTS gallery_entry (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('architecture','dataset')),
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    published BOOLEAN NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS gallery_upload (
    id UUID PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES app_account(id),
    draft JSONB NOT NULL,
    filename TEXT NOT NULL,
    size BIGINT NOT NULL,
    chunk_size INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    uploaded BIGINT NOT NULL DEFAULT 0,
    verified BIGINT NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'uploading',
    error TEXT,
    payload JSONB,
    result JSONB,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS gallery_upload_owner ON gallery_upload(owner_id) WHERE result IS NULL;
ALTER TABLE gallery_upload ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'gallery'
    CHECK (scope IN ('gallery','private'));
CREATE TABLE IF NOT EXISTS gallery_part (
    upload_id UUID NOT NULL REFERENCES gallery_upload(id) ON DELETE CASCADE,
    part INTEGER NOT NULL,
    digest TEXT NOT NULL,
    PRIMARY KEY (upload_id, part)
);

CREATE TABLE IF NOT EXISTS pipeline (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE pipeline ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES app_account(id);
CREATE INDEX IF NOT EXISTS pipeline_by_owner ON pipeline (owner_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS run (
    id UUID PRIMARY KEY,
    pipeline_id UUID REFERENCES pipeline(id),
    position INTEGER NOT NULL CHECK (position >= 0),
    stage TEXT NOT NULL CHECK (stage IN (
        'prepare-data', 'prepare-model', 'pretrain', 'continue-pretrain', 'sft', 'grpo', 'evaluate',
        'import-model', 'import-dataset'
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
ALTER TABLE run ADD COLUMN IF NOT EXISTS resources JSONB;
ALTER TABLE run ALTER COLUMN pipeline_id DROP NOT NULL;
ALTER TABLE run ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES app_account(id);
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

-- Personal tenants share the stable account ID used by assets and experiments.
ALTER TABLE app_account ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE app_account ADD COLUMN IF NOT EXISTS tenant_policy JSONB NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS tenant_policy_change (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES app_account(id),
    actor_id UUID NOT NULL REFERENCES app_account(id),
    before_settings JSONB NOT NULL,
    after_settings JSONB NOT NULL,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- One durable reservation per attempt, including its original prices.
CREATE TABLE IF NOT EXISTS training_usage (
    run_id UUID NOT NULL REFERENCES run(id),
    attempt INTEGER NOT NULL,
    owner_id UUID NOT NULL REFERENCES app_account(id),
    cpu_cores INTEGER NOT NULL,
    memory_mib INTEGER NOT NULL,
    disk_mib INTEGER NOT NULL,
    gpu_slots INTEGER NOT NULL,
    rates JSONB NOT NULL,
    reserved_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    started_at TIMESTAMPTZ,
    ended_at TIMESTAMPTZ,
    settled_at TIMESTAMPTZ,
    outcome TEXT,
    seconds NUMERIC(18,6),
    credits NUMERIC(28,6),
    PRIMARY KEY (run_id, attempt)
);
CREATE INDEX IF NOT EXISTS usage_by_tenant ON training_usage(owner_id, reserved_at DESC);
CREATE INDEX IF NOT EXISTS usage_open ON training_usage(owner_id) WHERE settled_at IS NULL;
ALTER TABLE training_usage ADD COLUMN IF NOT EXISTS workers INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS worker_interval (
    run_id UUID NOT NULL,
    attempt INTEGER NOT NULL,
    pod_uid TEXT NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    PRIMARY KEY (run_id, attempt, pod_uid),
    FOREIGN KEY (run_id, attempt) REFERENCES training_usage ON DELETE CASCADE
);

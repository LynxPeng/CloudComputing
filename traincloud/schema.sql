CREATE TABLE IF NOT EXISTS app_account (
    id UUID PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT true,
    tenant_policy JSONB NOT NULL DEFAULT '{}',
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS app_account_email ON app_account (lower(email));

-- A pending registration has no privileges and cannot own assets.
CREATE TABLE IF NOT EXISTS auth_email_link (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    username TEXT UNIQUE,
    password_hash TEXT,
    resend_hash TEXT,
    account_id UUID UNIQUE REFERENCES app_account(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (clock_timestamp() + interval '30 minutes'),
    CHECK (
        (account_id IS NULL AND username IS NOT NULL AND password_hash IS NOT NULL AND resend_hash IS NOT NULL)
        OR (account_id IS NOT NULL AND username IS NULL AND password_hash IS NULL AND resend_hash IS NULL)
    )
);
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
    email TEXT PRIMARY KEY,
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
    scope TEXT NOT NULL CHECK (scope IN ('gallery','private')),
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

CREATE TABLE IF NOT EXISTS gallery_part (
    upload_id UUID NOT NULL REFERENCES gallery_upload(id) ON DELETE CASCADE,
    part INTEGER NOT NULL,
    digest TEXT NOT NULL,
    PRIMARY KEY (upload_id, part)
);

CREATE TABLE IF NOT EXISTS pipeline (
    id UUID PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES app_account(id),
    started_at TIMESTAMPTZ,
    max_parallelism INTEGER NOT NULL DEFAULT 1 CHECK (max_parallelism > 0),
    revision BIGINT NOT NULL DEFAULT 0 CHECK (revision >= 0),
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pipeline_by_owner ON pipeline (owner_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS asset (
    id UUID PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES app_account(id),
    kind TEXT NOT NULL CHECK (kind IN ('dataset', 'model', 'report')),
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS asset_by_owner ON asset (owner_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS run (
    id UUID PRIMARY KEY,
    pipeline_id UUID REFERENCES pipeline(id),
    owner_id UUID NOT NULL REFERENCES app_account(id),
    output_asset_id UUID REFERENCES asset(id),
    resources JSONB NOT NULL CHECK (jsonb_typeof(resources) = 'object'),
    position INTEGER NOT NULL CHECK (position >= 0),
    stage TEXT NOT NULL CHECK (stage IN (
        'prepare-data', 'prepare-model', 'pretrain', 'continue-pretrain', 'sft', 'grpo', 'evaluate',
        'import-model', 'import-dataset'
    )),
    config JSONB NOT NULL CHECK (jsonb_typeof(config) = 'object'),
    status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN (
        'draft', 'waiting', 'submitted', 'pending', 'running', 'succeeded', 'failed', 'canceling', 'canceled', 'blocked'
    )),
    CHECK (status <> 'draft' OR pipeline_id IS NOT NULL),
    attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt > 0),
    resume_checkpoint TEXT,
    job_uid TEXT,
    message TEXT,
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (pipeline_id, position)
);

CREATE INDEX IF NOT EXISTS run_by_status ON run (status, created_at);
CREATE INDEX IF NOT EXISTS run_by_owner ON run (owner_id, created_at DESC, id DESC);

-- At most one outstanding reconciliation delay per task. Never delay cancellation.
CREATE TABLE IF NOT EXISTS reconcile_retry (
    run_id UUID PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    reason TEXT NOT NULL,
    failures INTEGER NOT NULL,
    next_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS run_attempt (
    run_id UUID NOT NULL REFERENCES run(id),
    attempt INTEGER NOT NULL,
    status TEXT NOT NULL,
    resume_checkpoint TEXT,
    job_uid TEXT,
    message TEXT,
    result JSONB,
    finished_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, attempt)
);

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
    CHECK ((source_run_id IS NULL) = (source_attempt IS NULL)),
    CHECK (source_run_id IS NULL OR (metadata ? 'input_versions' AND jsonb_typeof(metadata->'input_versions') = 'object'))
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

CREATE INDEX IF NOT EXISTS run_task_consumers ON run_task_input(source_run_id, run_id);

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
    workers INTEGER NOT NULL CHECK (workers > 0),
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

CREATE TABLE IF NOT EXISTS worker_interval (
    run_id UUID NOT NULL,
    attempt INTEGER NOT NULL,
    pod_uid TEXT NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    PRIMARY KEY (run_id, attempt, pod_uid),
    FOREIGN KEY (run_id, attempt) REFERENCES training_usage ON DELETE CASCADE
);


CREATE TABLE md.feed_job (
    job_key text PRIMARY KEY,
    source text NOT NULL, api text NOT NULL, scope text NOT NULL,
    from_day date NOT NULL, to_day date NOT NULL, slot text NOT NULL DEFAULT '',
    round text NOT NULL DEFAULT '', priority integer NOT NULL,
    state text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready','running','done','split','blocked','failed')),
    due_at timestamptz NOT NULL DEFAULT now(), generation bigint NOT NULL DEFAULT 0,
    lease_until timestamptz, attempts integer NOT NULL DEFAULT 0, reason text, assigned_account text,
    CHECK (from_day <= to_day)
);
CREATE INDEX feed_pending ON md.feed_job (priority,due_at,job_key) WHERE state IN ('ready','running','blocked');

CREATE TABLE md.feed_attempt (
    attempt_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    job_key text NOT NULL REFERENCES md.feed_job, generation bigint NOT NULL,
    account_alias text NOT NULL, quota_group text NOT NULL, api text NOT NULL,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
    outcome text, UNIQUE(job_key,generation)
);
CREATE INDEX feed_usage_account ON md.feed_attempt(account_alias,started_at);
CREATE INDEX feed_usage_group ON md.feed_attempt(quota_group,started_at);
CREATE INDEX feed_usage_api ON md.feed_attempt(account_alias,api,started_at);
ALTER TABLE md.source_batch ADD COLUMN feed_attempt_id bigint REFERENCES md.feed_attempt
    DEFAULT nullif(current_setting('md.feed_attempt_id',true),'')::bigint;
CREATE TABLE md.feed_minute_recovery (
    attempt_id bigint PRIMARY KEY REFERENCES md.feed_attempt, source text NOT NULL,
    symbol text NOT NULL, trade_date date NOT NULL, acquired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
    minute_label text NOT NULL, digest text NOT NULL, row_count integer NOT NULL, payload text
);
CREATE INDEX feed_recovery_lookup ON md.feed_minute_recovery(source,symbol,trade_date,attempt_id DESC);
CREATE TABLE md.feed_cooldown (
    domain text PRIMARY KEY, until_at timestamptz NOT NULL, reason text NOT NULL
);
CREATE TABLE md.feed_plan (
    source text NOT NULL, plan_key text NOT NULL, completed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(source,plan_key)
);
CREATE TABLE md.feed_missing_minute (
    source text NOT NULL, symbol text NOT NULL, minute_end timestamp NOT NULL,
    reason text NOT NULL, PRIMARY KEY(source,symbol,minute_end)
);
CREATE TABLE md.feed_history (
    source text NOT NULL, symbol text NOT NULL, start_policy text NOT NULL,
    scheduled_through date NOT NULL, PRIMARY KEY(source,symbol,start_policy)
);
CREATE TABLE md.feed_archive (
    source text NOT NULL, exchange text NOT NULL, trade_date date NOT NULL,
    retry_at timestamptz NOT NULL DEFAULT now(), rounds integer NOT NULL DEFAULT 0,
    state text NOT NULL DEFAULT 'ready', PRIMARY KEY(source,exchange,trade_date)
);
CREATE TABLE md.feed_minute_clock (
    source text NOT NULL, exchange text NOT NULL, trade_date date NOT NULL,
    scheduled_through time NOT NULL, PRIMARY KEY(source,exchange,trade_date)
);

CREATE TABLE md.market_close_receipt (
    job_key text PRIMARY KEY REFERENCES md.feed_job,
    attempt_id bigint NOT NULL UNIQUE REFERENCES md.feed_attempt,
    source text NOT NULL,
    dataset text NOT NULL CHECK (dataset IN ('daily','suspend_d','stk_limit')),
    trade_date date NOT NULL,
    request_id text NOT NULL,
    epoch uuid NOT NULL,
    release_id bigint NOT NULL REFERENCES md.publication,
    available_at timestamptz,
    received_rows integer NOT NULL,
    included_rows integer NOT NULL,
    excluded_rows integer NOT NULL,
    catalog_count integer NOT NULL,
    raw_rows jsonb NOT NULL CHECK (jsonb_typeof(raw_rows)='array'),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    venue_counts jsonb NOT NULL,
    CHECK (received_rows = included_rows + excluded_rows)
);
CREATE INDEX market_close_version ON md.market_close_receipt (trade_date,dataset,epoch,release_id,available_at);

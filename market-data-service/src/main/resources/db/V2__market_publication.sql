-- Publication zero describes an empty catalog. All writers serialize on this row.
CREATE TABLE md.publish_head (
    singleton boolean PRIMARY KEY CHECK (singleton),
    epoch uuid NOT NULL,
    release_id bigint NOT NULL CHECK (release_id >= 0)
);
INSERT INTO md.publish_head VALUES (true, gen_random_uuid(), 0);
CREATE TABLE md.publication (
    release_id bigint PRIMARY KEY,
    changed_rows integer NOT NULL,
    visibility_observed_at timestamptz
);
INSERT INTO md.publication VALUES (0, 0, clock_timestamp());

CREATE TABLE md.instrument (
    instrument_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    symbol text NOT NULL UNIQUE
);
CREATE TABLE md.instrument_listing_rev (
    instrument_id bigint NOT NULL REFERENCES md.instrument,
    release_id bigint NOT NULL,
    exchange text NOT NULL,
    name text, list_status text, list_date date, delist_date date,
    is_retracted boolean NOT NULL,
    PRIMARY KEY (instrument_id,release_id)
);
CREATE TABLE md.calendar_rev (
    exchange text NOT NULL,
    trade_date date NOT NULL,
    release_id bigint NOT NULL,
    batch_id bigint NOT NULL,
    is_open boolean,
    is_retracted boolean NOT NULL,
    PRIMARY KEY (exchange,trade_date,release_id),
    CHECK (is_retracted = (is_open IS NULL))
);
-- Only whitelisted provider columns enter the audit. Full request payloads contain credentials.
CREATE TABLE md.source_batch (
    batch_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source text NOT NULL, endpoint text NOT NULL,
    received_at timestamptz NOT NULL, validated_at timestamptz NOT NULL,
    release_id bigint NOT NULL, row_count integer NOT NULL,
    digest text NOT NULL, payload_gzip bytea, minute_day date
);
CREATE INDEX source_batch_minute_day ON md.source_batch(minute_day) WHERE minute_day IS NOT NULL;

CREATE TABLE md.source_projection (
    endpoint text NOT NULL, symbol text NOT NULL, trade_date date NOT NULL, row_key text NOT NULL,
    release_id bigint NOT NULL, source text NOT NULL, batch_id bigint NOT NULL REFERENCES md.source_batch,
    payload jsonb NOT NULL, is_retracted boolean NOT NULL,
    PRIMARY KEY(endpoint,symbol,trade_date,row_key,release_id)
);
-- Latest accepted semantic value. A replay is compared to the current value, so A→B→A is retained.
CREATE TABLE md.fact_head (
    dataset text NOT NULL, symbol text NOT NULL, trade_date date NOT NULL, row_key text NOT NULL,
    source text NOT NULL, canonical jsonb NOT NULL, is_retracted boolean NOT NULL,
    PRIMARY KEY(dataset,symbol,trade_date,row_key)
);
CREATE INDEX fact_head_minute_expiry ON md.fact_head(trade_date) WHERE dataset='minute';

CREATE TABLE md.coverage_rev (
    symbol text NOT NULL, trade_date date NOT NULL, release_id bigint NOT NULL,
    status text NOT NULL CHECK(status IN ('closed','quoted','suspended','pending_daily')),
    conflict boolean NOT NULL,
    PRIMARY KEY (symbol,trade_date,release_id)
);
CREATE TABLE md.archive_day_rev (
    exchange text NOT NULL, trade_date date NOT NULL, release_id bigint NOT NULL,
    status text NOT NULL CHECK(status IN ('archived','pending_daily')),
    details jsonb NOT NULL,
    PRIMARY KEY(exchange,trade_date,release_id)
);
CREATE TABLE md.minute_day (
    trade_date date PRIMARY KEY, state text NOT NULL CHECK(state IN ('open','sealed','expired')),
    sealed_release bigint
);

CREATE TABLE md.frozen_import (
    snapshot_id text PRIMARY KEY, symbol text NOT NULL, range_start date NOT NULL, range_end date NOT NULL,
    source text NOT NULL, original_retrieved_at timestamptz NOT NULL,
    release_id bigint NOT NULL REFERENCES md.publication
);

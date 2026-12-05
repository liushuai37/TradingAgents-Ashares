-- Independent complete daily list and seat receipts, including verified empty responses.
CREATE TABLE md.dragon_disclosure_packet (
    shard_id smallint NOT NULL CHECK (shard_id = md.symbol_shard_v1(symbol)),
    symbol text NOT NULL,
    digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
    rows jsonb NOT NULL CHECK (jsonb_typeof(rows) = 'array'),
    PRIMARY KEY (shard_id, symbol, digest)
) PARTITION BY LIST (shard_id);
DO $$
BEGIN
    FOR bucket IN 0..127 LOOP
        EXECUTE format('CREATE TABLE md.%I PARTITION OF md.dragon_disclosure_packet FOR VALUES IN (%s)',
                       'dragon_disclosure_packet_' || lpad(bucket::text, 3, '0'), bucket);
    END LOOP;
END $$;
CREATE TABLE md.dragon_disclosure_receipt (
    job_key text PRIMARY KEY REFERENCES md.feed_job,
    attempt_id bigint NOT NULL UNIQUE REFERENCES md.feed_attempt,
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    shard_id smallint NOT NULL,
    symbol text NOT NULL,
    digest text NOT NULL,
    FOREIGN KEY (shard_id, symbol, digest) REFERENCES md.dragon_disclosure_packet (shard_id, symbol, digest)
);
CREATE INDEX dragon_disclosure_job_lookup ON md.feed_job (api, source, scope, from_day, to_day, round DESC)
    WHERE api IN ('top_list','top_inst');

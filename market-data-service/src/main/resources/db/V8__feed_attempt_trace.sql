ALTER TABLE md.feed_attempt ADD COLUMN trace_id text
    CHECK (trace_id ~ '^[0-9a-f]{32}$' AND trace_id <> repeat('0',32));
CREATE INDEX feed_attempt_trace ON md.feed_attempt(trace_id) WHERE trace_id IS NOT NULL;

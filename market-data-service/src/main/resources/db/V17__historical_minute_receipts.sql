-- Keep compact minute evidence after the temporary historical price payload expires.
CREATE INDEX minute_rev_by_close ON md.minute_rev(minute_end_at);
ALTER TABLE md.minute_day ADD COLUMN expiry_observed_at timestamptz;
ALTER TABLE md.feed_minute_recovery ADD COLUMN receipt_slots bit(240),
    ADD COLUMN visibility_observed_at timestamptz;
CREATE FUNCTION md.recovery_minute_slots(payload text) RETURNS bit(240)
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT coalesce(bit_or(md.trading_minute_bit((r->>'minute_end_at')::timestamptz)),B'0'::bit(240))
    FROM jsonb_array_elements(payload::jsonb) r
$$;
UPDATE md.feed_minute_recovery SET receipt_slots=md.recovery_minute_slots(payload)
    WHERE payload IS NOT NULL;
CREATE INDEX historical_minute_receipt_day ON md.feed_minute_recovery(trade_date,symbol);
CREATE INDEX historical_minute_receipt_pending ON md.feed_minute_recovery(attempt_id)
    WHERE visibility_observed_at IS NULL;

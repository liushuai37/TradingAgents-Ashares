-- Indexed by source and day so polling reads one compact row per quoted stock.
CREATE TABLE md.feed_minute_coverage (
    source text NOT NULL, trade_date date NOT NULL, symbol text NOT NULL,
    slots bit(240) NOT NULL,
    PRIMARY KEY(source,trade_date,symbol)
);
CREATE FUNCTION md.trading_minute_bit(stamp timestamptz) RETURNS bit(240)
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE WHEN m BETWEEN 571 AND 690 THEN set_bit(B'0'::bit(240),m-571,1)
                WHEN m BETWEEN 781 AND 900 THEN set_bit(B'0'::bit(240),m-661,1)
                ELSE B'0'::bit(240) END
    FROM (SELECT extract(hour FROM t)::integer*60+extract(minute FROM t)::integer m
          FROM (SELECT stamp AT TIME ZONE 'Asia/Shanghai' AS t) local_time) session_minute
$$;

ALTER TABLE md.minute_day ADD COLUMN coverage_known boolean NOT NULL DEFAULT true;
-- Pre-migration expired partitions can already have been purged.
UPDATE md.minute_day SET coverage_known=false WHERE state='expired';
INSERT INTO md.feed_minute_coverage(source,trade_date,symbol,slots)
SELECT f.source,f.trade_date,f.symbol,bit_or(md.trading_minute_bit(f.row_key::timestamptz))
FROM md.fact_head f JOIN md.minute_day d USING(trade_date)
WHERE f.dataset='minute' AND NOT f.is_retracted AND d.coverage_known
GROUP BY f.source,f.trade_date,f.symbol;

CREATE INDEX feed_live_minute_jobs ON md.feed_job(source,from_day)
    WHERE api IN ('rt_min','rt_min_daily');

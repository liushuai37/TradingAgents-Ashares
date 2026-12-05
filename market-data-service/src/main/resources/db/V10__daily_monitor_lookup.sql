-- Both single-day jobs and earlier, possibly split, backfills cover an observation date.
CREATE INDEX feed_daily_job_range ON md.feed_job USING gist (daterange(from_day, to_day, '[]'))
    WHERE api IN ('daily', 'adj_factor', 'suspend_d');

CREATE INDEX fact_head_daily_monitor_day ON md.fact_head (trade_date, dataset, symbol)
    WHERE NOT is_retracted AND dataset IN ('daily', 'adj_factor', 'suspend_d');

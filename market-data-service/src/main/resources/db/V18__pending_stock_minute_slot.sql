-- A cumulative-only feed can enqueue one job per listed stock per minute. Keep
-- the deadline-sensitive claim confined to that minute's unfinished jobs.
CREATE INDEX feed_pending_stock_minute_slot ON md.feed_job(source,from_day,slot)
    WHERE priority=1 AND api IN ('rt_min','rt_min_daily') AND state IN ('ready','running','blocked');

-- Admission also counts running workers, checks overlapping stock windows and
-- counts occupied account slots. Only the small live lease set is relevant.
CREATE INDEX feed_running_leases ON md.feed_job(lease_until) WHERE state='running';

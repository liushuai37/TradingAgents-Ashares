-- Monitor read paths. The job and its accepted batch are committed together.
CREATE INDEX feed_daily_job_day ON md.feed_job(source, to_day, from_day, scope)
    WHERE api IN ('daily','adj_factor','suspend_d') AND state <> 'split';
CREATE INDEX source_batch_feed_attempt ON md.source_batch(feed_attempt_id)
    WHERE feed_attempt_id IS NOT NULL;

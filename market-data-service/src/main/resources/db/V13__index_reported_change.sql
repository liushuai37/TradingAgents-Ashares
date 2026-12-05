-- A null on older industry bars means the upstream percentage was not retained.
ALTER TABLE md.index_daily_rev ADD COLUMN source_pct_change numeric
    CHECK (source_pct_change >= -100 AND (kind = 'sw_l1' OR source_pct_change IS NULL));

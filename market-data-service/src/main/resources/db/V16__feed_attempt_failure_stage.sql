ALTER TABLE md.feed_attempt
    ADD COLUMN failure_stage text CHECK (failure_stage IN ('provider','validation','publication')),
    ADD COLUMN failure_detail varchar(120);

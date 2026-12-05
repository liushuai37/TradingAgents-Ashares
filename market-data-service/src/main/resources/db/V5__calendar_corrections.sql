-- A subsequent calendar release can close a previously archived day or withdraw its calendar fact.
ALTER TABLE md.coverage_rev DROP CONSTRAINT coverage_rev_status_check,
  ADD CHECK (status IN ('closed','quoted','suspended','pending_daily','calendar_unknown'));
ALTER TABLE md.archive_day_rev DROP CONSTRAINT archive_day_rev_status_check,
  ADD CHECK (status IN ('archived','pending_daily','closed','calendar_unknown'));
CREATE INDEX coverage_day_symbol ON md.coverage_rev(trade_date,symbol,release_id DESC);
CREATE INDEX publication_confirmation_pending ON md.publication(release_id) WHERE visibility_observed_at IS NULL;

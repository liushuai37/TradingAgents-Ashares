-- Indices are a distinct series; a level in points is never adjusted by a stock factor.
CREATE TABLE md.index_catalog_rev (
    kind text NOT NULL CHECK(kind IN ('broad','sw_l1')),
    index_code text NOT NULL,
    release_id bigint NOT NULL, batch_id bigint NOT NULL REFERENCES md.source_batch,
    name text, exchange text, industry_code text, is_retracted boolean NOT NULL, payload jsonb NOT NULL,
    PRIMARY KEY(kind,index_code,release_id)
);
CREATE TABLE md.index_daily_rev (
    kind text NOT NULL CHECK(kind IN ('broad','sw_l1')),
    index_code text NOT NULL, trade_date date NOT NULL,
    release_id bigint NOT NULL, batch_id bigint NOT NULL REFERENCES md.source_batch,
    open_px md.positive_value, high_px md.positive_value, low_px md.positive_value, close_px md.positive_value,
    source_volume md.nonnegative_value, source_amount md.nonnegative_value, volume_unit text NOT NULL, amount_unit text NOT NULL,
    is_retracted boolean NOT NULL,
    PRIMARY KEY(kind,index_code,trade_date,release_id),
    CHECK (CASE WHEN is_retracted THEN num_nonnulls(open_px,high_px,low_px,close_px,source_volume,source_amount)=0
      ELSE num_nonnulls(open_px,high_px,low_px,close_px)=4 AND low_px<=least(open_px,close_px)
           AND high_px>=greatest(open_px,close_px) END)
);
CREATE INDEX index_daily_by_date ON md.index_daily_rev(kind,trade_date,index_code,release_id DESC);

CREATE TABLE md.industry_member_rev (
    classification_version text NOT NULL, instrument_id bigint NOT NULL REFERENCES md.instrument,
    index_code text NOT NULL, effective_from date NOT NULL, effective_to date,
    release_id bigint NOT NULL, batch_id bigint NOT NULL REFERENCES md.source_batch,
    is_retracted boolean NOT NULL, payload jsonb NOT NULL,
    PRIMARY KEY(classification_version,index_code,instrument_id,effective_from,release_id),
    CHECK(effective_to IS NULL OR effective_to>=effective_from)
);
CREATE INDEX industry_member_by_stock ON md.industry_member_rev(instrument_id,effective_from,release_id DESC);

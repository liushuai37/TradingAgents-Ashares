-- PostgreSQL 17 • 空行情库的分表建库脚本（架构设计 §4.3–4.4）。
-- 仅在所选测试库或新库执行：psql -X -v ON_ERROR_STOP=1 -d <数据库> -f <本文件>
-- 证券目录、交易日历、来源批次、发布事务和覆盖清单由完整服务迁移提供。
-- 此脚本不创建数据库或角色。512 张事实叶表一次创建；没有预置业务日期。
BEGIN;

CREATE SCHEMA md;
SET LOCAL search_path = pg_catalog;

-- 此函数接收已规范化的完整代码。在登记前去除外侧空格，保留前导零，
-- 后缀转为 ASCII 大写；缺少交易所时先由证券目录消歧。字节序比较与 locale 无关。
CREATE FUNCTION md.symbol_shard_v1(route_symbol text) RETURNS smallint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT bucket::smallint
    FROM generate_series(0, 127) AS buckets(bucket)
    ORDER BY sha256(convert_to(route_symbol || '|' || lpad(bucket::text, 3, '0'), 'UTF8')) DESC,
             bucket
    LIMIT 1
$$;

CREATE TABLE md.instrument_route (
    instrument_id bigint PRIMARY KEY,
    route_symbol  text NOT NULL CHECK (route_symbol COLLATE "C" ~ '^[0-9]{6}[.][A-Z]+$'),
    shard_id      smallint NOT NULL CHECK (shard_id = md.symbol_shard_v1(route_symbol)),
    UNIQUE (instrument_id, shard_id)
);
COMMENT ON COLUMN md.instrument_route.route_symbol IS
    '首次登记的规范代码。后续代码变动写证券别名历史；同一代码可在不同时期对应不同证券 ID。';

-- PostgreSQL 的 NaN 排在 +Infinity 之后。两种域都排除非有限值，
-- 同时允许 NULL 以表示字段缺失或墓碑。NUMERIC 保留有效精度。
CREATE DOMAIN md.positive_value AS numeric
    CHECK (VALUE > 0 AND VALUE < 'Infinity'::numeric);
CREATE DOMAIN md.nonnegative_value AS numeric
    CHECK (VALUE >= 0 AND VALUE < 'Infinity'::numeric);

-- 各版本表的 batch_id 对应独立采集清单，release_id 对应全库发布清单。
-- 同一业务键在水位 W 下先选最新版本，再处理 is_retracted。
-- 无报价的停牌日或缺数日不生成日 K；已发布报价撤回时追加空值墓碑。
CREATE TABLE md.daily_bar_rev (
    shard_id smallint NOT NULL,
    instrument_id bigint NOT NULL,
    trade_date date NOT NULL,
    release_id bigint NOT NULL CHECK (release_id > 0),
    batch_id bigint NOT NULL,
    received_at timestamptz NOT NULL,
    validated_at timestamptz NOT NULL CHECK (validated_at >= received_at),
    is_retracted boolean NOT NULL DEFAULT false,
    open_px md.positive_value,
    high_px md.positive_value,
    low_px md.positive_value,
    close_px md.positive_value,
    volume_lots md.nonnegative_value,
    amount_thousand_cny md.nonnegative_value,
    volume_shares md.nonnegative_value,
    amount_cny md.nonnegative_value,
    after_hours_volume_shares md.nonnegative_value,
    after_hours_amount_cny md.nonnegative_value,
    quantity_missing_reason text CHECK (btrim(quantity_missing_reason) <> ''),
    PRIMARY KEY (shard_id, instrument_id, trade_date, release_id),
    FOREIGN KEY (instrument_id, shard_id) REFERENCES md.instrument_route (instrument_id, shard_id),
    CHECK (CASE WHEN is_retracted THEN
        num_nonnulls(open_px, high_px, low_px, close_px, volume_lots, amount_thousand_cny,
                     volume_shares, amount_cny, after_hours_volume_shares, after_hours_amount_cny,
                     quantity_missing_reason) = 0
    ELSE
        num_nonnulls(open_px, high_px, low_px, close_px) = 4
        AND low_px <= least(open_px, close_px) AND high_px >= greatest(open_px, close_px)
        AND (num_nonnulls(volume_shares, amount_cny) = 2 OR quantity_missing_reason IS NOT NULL)
    END)
) PARTITION BY LIST (shard_id);

-- 复权因子按自己的采集批次发布，当日没有日 K 也可以发布因子。
CREATE TABLE md.factor_rev (
    shard_id smallint NOT NULL,
    instrument_id bigint NOT NULL,
    trade_date date NOT NULL,
    release_id bigint NOT NULL CHECK (release_id > 0),
    batch_id bigint NOT NULL,
    received_at timestamptz NOT NULL,
    validated_at timestamptz NOT NULL CHECK (validated_at >= received_at),
    is_retracted boolean NOT NULL DEFAULT false,
    adj_factor md.positive_value,
    PRIMARY KEY (shard_id, instrument_id, trade_date, release_id),
    FOREIGN KEY (instrument_id, shard_id) REFERENCES md.instrument_route (instrument_id, shard_id),
    CHECK (is_retracted = (adj_factor IS NULL))
) PARTITION BY LIST (shard_id);

-- 原 suspend_type → event_type；原 suspend_timing 原样保留，空串表示未注明时段。
-- source_slot 为稳定的供应商事件 ID 或来源时段键，例如 'timing:' || suspend_timing。
-- 撤回已消失事件时沿用原 event_type / source_slot，载荷置 NULL。
CREATE TABLE md.suspension_rev (
    shard_id smallint NOT NULL,
    instrument_id bigint NOT NULL,
    trade_date date NOT NULL,
    event_type text NOT NULL CHECK (event_type IN ('S', 'R')),
    source_slot text NOT NULL CHECK (btrim(source_slot) <> ''),
    release_id bigint NOT NULL CHECK (release_id > 0),
    batch_id bigint NOT NULL,
    received_at timestamptz NOT NULL,
    validated_at timestamptz NOT NULL CHECK (validated_at >= received_at),
    is_retracted boolean NOT NULL DEFAULT false,
    suspend_timing text,
    PRIMARY KEY (shard_id, instrument_id, trade_date, event_type, source_slot, release_id),
    FOREIGN KEY (instrument_id, shard_id) REFERENCES md.instrument_route (instrument_id, shard_id),
    CHECK (is_retracted = (suspend_timing IS NULL))
) PARTITION BY LIST (shard_id);

CREATE TABLE md.minute_rev (
    shard_id smallint NOT NULL,
    instrument_id bigint NOT NULL,
    trade_date date NOT NULL,
    minute_end_at timestamptz NOT NULL,
    release_id bigint NOT NULL CHECK (release_id > 0),
    batch_id bigint NOT NULL,
    received_at timestamptz NOT NULL,
    validated_at timestamptz NOT NULL CHECK (validated_at >= received_at),
    is_retracted boolean NOT NULL DEFAULT false,
    open_px md.positive_value,
    high_px md.positive_value,
    low_px md.positive_value,
    close_px md.positive_value,
    volume_shares md.nonnegative_value,
    amount_cny md.nonnegative_value,
    quantity_missing_reason text CHECK (btrim(quantity_missing_reason) <> ''),
    session_code text,
    PRIMARY KEY (shard_id, instrument_id, trade_date, minute_end_at, release_id),
    FOREIGN KEY (instrument_id, shard_id) REFERENCES md.instrument_route (instrument_id, shard_id),
    CHECK (trade_date = (minute_end_at AT TIME ZONE 'Asia/Shanghai')::date),
    CHECK (extract(second FROM minute_end_at AT TIME ZONE 'Asia/Shanghai') = 0),
    CHECK (CASE WHEN is_retracted THEN
        num_nonnulls(open_px, high_px, low_px, close_px, volume_shares, amount_cny,
                     quantity_missing_reason, session_code) = 0
    ELSE
        num_nonnulls(open_px, high_px, low_px, close_px) = 4
        AND low_px <= least(open_px, close_px) AND high_px >= greatest(open_px, close_px)
        AND (num_nonnulls(volume_shares, amount_cny) = 2 OR quantity_missing_reason IS NOT NULL)
    END)
) PARTITION BY LIST (shard_id);

DO $$
DECLARE
    parent_name text;
    bucket integer;
BEGIN
    FOREACH parent_name IN ARRAY ARRAY['daily_bar_rev', 'factor_rev', 'suspension_rev', 'minute_rev']
    LOOP
        FOR bucket IN 0..127 LOOP
            EXECUTE format('CREATE TABLE md.%I PARTITION OF md.%I FOR VALUES IN (%s)',
                           parent_name || '_' || lpad(bucket::text, 3, '0'), parent_name, bucket);
        END LOOP;
    END LOOP;
END
$$;

-- 跨股按交易日取一页；单股按桶和 instrument_id 查询时可使用各叶表主键。
CREATE INDEX daily_bar_rev_by_day ON md.daily_bar_rev (trade_date, instrument_id, release_id DESC);
CREATE INDEX factor_rev_by_day ON md.factor_rev (trade_date, instrument_id, release_id DESC);
CREATE INDEX suspension_rev_by_day ON md.suspension_rev
    (trade_date, instrument_id, event_type, source_slot, release_id DESC);
CREATE INDEX minute_rev_trade_day ON md.minute_rev (trade_date);

-- 指向具体版本（包括墓碑），修正旧分钟时其发布位置仍前进。
-- 同一发布内跨桶分配 item_no。到期回收时先移除该日指针，再清理桶内事实。
CREATE TABLE md.minute_change (
    trade_date date NOT NULL,
    release_id bigint NOT NULL,
    item_no integer NOT NULL CHECK (item_no > 0),
    shard_id smallint NOT NULL,
    instrument_id bigint NOT NULL,
    minute_end_at timestamptz NOT NULL,
    PRIMARY KEY (trade_date, release_id, item_no),
    UNIQUE (trade_date, shard_id, instrument_id, minute_end_at, release_id),
    FOREIGN KEY (shard_id, instrument_id, trade_date, minute_end_at, release_id)
        REFERENCES md.minute_rev (shard_id, instrument_id, trade_date, minute_end_at, release_id)
) PARTITION BY RANGE (trade_date);
CREATE INDEX minute_change_by_stock ON md.minute_change (trade_date, instrument_id, release_id, item_no);

-- 开盘前绑定日期执行：SELECT md.create_minute_change_partition($1::date)。
-- 此处仅创建全市场的发布索引分区；传入下一个交易日不会增加分钟事实叶表。
CREATE FUNCTION md.create_minute_change_partition(target_day date) RETURNS void
LANGUAGE plpgsql STRICT SET search_path = pg_catalog AS $$
DECLARE
    child_name text := 'minute_change_' || to_char(target_day, 'YYYYMMDD');
BEGIN
    IF NOT isfinite(target_day) OR target_day < DATE '0001-01-01' OR target_day > DATE '9999-12-31' THEN
        RAISE EXCEPTION 'invalid partition day: %', target_day;
    END IF;
    -- 同一天的准备作业可并发重试。名称限定在服务自有的 md schema。
    PERFORM pg_advisory_xact_lock('md.minute_change'::regclass::integer, target_day - DATE '2000-01-01');
    EXECUTE format(
        'CREATE TABLE IF NOT EXISTS md.%I PARTITION OF md.minute_change FOR VALUES FROM (%L) TO (%L)',
        child_name, target_day, target_day + 1
    );
END
$$;

COMMIT;

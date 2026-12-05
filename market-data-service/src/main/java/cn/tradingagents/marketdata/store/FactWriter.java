package cn.tradingagents.marketdata.store;

import java.sql.Timestamp;
import java.time.LocalDate;
import org.springframework.jdbc.core.JdbcTemplate;

/** Set-based SQL over one validated, connection-local batch. */
final class FactWriter {
    private final JdbcTemplate db;
    FactWriter(JdbcTemplate db) { this.db = db; }

    void createStage() {
        db.execute("""
            CREATE TEMP TABLE md_incoming (
                dataset text, symbol text, trade_date date, row_key text, is_retracted boolean,
                canonical jsonb, payload jsonb, PRIMARY KEY(dataset,symbol,trade_date,row_key)
            ) ON COMMIT DROP
            """);
    }

    void stage(String rows) {
        db.update("TRUNCATE pg_temp.md_incoming");
        db.update("""
            INSERT INTO pg_temp.md_incoming
            SELECT dataset,symbol,day,row_key,is_retracted,canonical,payload
            FROM jsonb_to_recordset(?::jsonb) AS x(dataset text,symbol text,day date,row_key text,
                  is_retracted boolean, canonical jsonb, payload jsonb)
            """,rows);
    }

    void retractMissing(String symbol, LocalDate from, LocalDate to) {
        // Only complete, single-instrument suspension responses authorize inferring a deletion.
        db.update("""
            INSERT INTO pg_temp.md_incoming
            SELECT h.dataset,h.symbol,h.trade_date,h.row_key,true,'{}'::jsonb,'{}'::jsonb
            FROM md.fact_head h WHERE h.dataset='suspend_d' AND h.symbol=?
              AND h.trade_date BETWEEN ? AND ? AND NOT h.is_retracted
              AND NOT EXISTS (SELECT FROM pg_temp.md_incoming i
                              WHERE (i.dataset,i.symbol,i.trade_date,i.row_key) =
                                    (h.dataset,h.symbol,h.trade_date,h.row_key))
            """,symbol,from,to);
    }

    int keepChanged(String source) {
        db.update("""
            DELETE FROM pg_temp.md_incoming i USING md.fact_head h
            WHERE (i.dataset,i.symbol,i.trade_date,i.row_key)=(h.dataset,h.symbol,h.trade_date,h.row_key)
              AND (i.canonical,i.is_retracted,?)=(h.canonical,h.is_retracted,h.source)
            """,source);
        return db.queryForObject("SELECT count(*) FROM pg_temp.md_incoming",Integer.class);
    }

    void mergeClosingFacts() {
        // Historical batch loads may supply omitted fields. Never undo a prior retraction, replace a
        // conflicting reported price/quantity, or discard a known value because the new source omitted it.
        if(Boolean.TRUE.equals(db.queryForObject("""
            select exists(select from pg_temp.md_incoming i join md.fact_head h using(dataset,symbol,trade_date,row_key)
              where h.is_retracted or exists(select from jsonb_each(i.canonical) f
                where jsonb_exists(h.canonical,f.key) and h.canonical->f.key <> f.value))
            """,Boolean.class)))
            throw new IllegalArgumentException("Conflicting published closing fact");
        db.update("""
            delete from pg_temp.md_incoming i using md.fact_head h
            where (h.dataset,h.symbol,h.trade_date,h.row_key)=(i.dataset,i.symbol,i.trade_date,i.row_key)
              and i.canonical <@ h.canonical
            """);
        db.update("""
            update pg_temp.md_incoming i set canonical=h.canonical||i.canonical,
                   payload=coalesce((select p.payload from md.source_projection p where
                     (p.endpoint,p.symbol,p.trade_date,p.row_key)=(h.dataset,h.symbol,h.trade_date,h.row_key)
                     order by p.release_id desc limit 1),'{}'::jsonb)||jsonb_strip_nulls(i.payload)
            from md.fact_head h where (h.dataset,h.symbol,h.trade_date,h.row_key)=(i.dataset,i.symbol,i.trade_date,i.row_key)
            """);
    }

    void write(String dataset,String source,long release,long batch,Timestamp received,Timestamp validated) {
        if (dataset.equals("trade_cal")) {
            db.update("""
                INSERT INTO md.calendar_rev(exchange,trade_date,release_id,batch_id,is_open,is_retracted)
                SELECT symbol,trade_date,?,?,(canonical->>'is_open')='1',is_retracted FROM pg_temp.md_incoming
                """,release,batch);
        } else if (IndexFacts.FIELDS.containsKey(dataset)) {
            if(dataset.equals("index_member_all")) register("SELECT DISTINCT symbol FROM pg_temp.md_incoming");
            IndexFacts.write(db,dataset,release,batch);
        } else if(!dataset.equals("stk_limit") && !dataset.equals("idx_mins")) {
            register("SELECT DISTINCT symbol FROM pg_temp.md_incoming");
            String join = " FROM pg_temp.md_incoming i JOIN md.instrument ins USING(symbol) JOIN md.instrument_route r USING(instrument_id)";
            if (dataset.equals("stock_basic")) {
                db.update("""
                    INSERT INTO md.instrument_listing_rev(instrument_id,release_id,exchange,name,list_status,list_date,delist_date,is_retracted)
                    SELECT ins.instrument_id,?, CASE right(i.symbol,2) WHEN 'SH' THEN 'SSE' WHEN 'SZ' THEN 'SZSE' ELSE 'BSE' END,
                           canonical->>'name',canonical->>'list_status',(canonical->>'list_date')::date,
                           (canonical->>'delist_date')::date,is_retracted
                    """ + join, release);
            } else {
                String header = "shard_id,instrument_id,trade_date,release_id,batch_id,received_at,validated_at,is_retracted";
                String keys = "r.shard_id,r.instrument_id,i.trade_date,?,?,?, ?,i.is_retracted";
                String ohlc = "(canonical->>'open')::numeric,(canonical->>'high')::numeric,(canonical->>'low')::numeric,(canonical->>'close')::numeric";
                String amounts = "CASE WHEN NOT i.is_retracted AND (NOT jsonb_exists(canonical,'vol') OR NOT jsonb_exists(canonical,'amount')) THEN 'source omitted quantity or amount' END";
                String target;
                String columns;
                String values;
                switch (dataset) {
                    case "daily" -> {
                        target="md.daily_bar_rev";
                        columns="open_px,high_px,low_px,close_px,volume_lots,amount_thousand_cny,volume_shares,amount_cny,after_hours_volume_shares,after_hours_amount_cny,quantity_missing_reason";
                        values=ohlc + ",(canonical->>'vol')::numeric,(canonical->>'amount')::numeric,(canonical->>'vol')::numeric*100,"
                            + "(canonical->>'amount')::numeric*1000,(canonical->>'ah_vol')::numeric*100,(canonical->>'ah_amount')::numeric*1000," + amounts;
                    }
                    case "adj_factor" -> {
                        target="md.factor_rev"; columns="adj_factor"; values="(canonical->>'adj_factor')::numeric";
                    }
                    case "suspend_d" -> {
                        target="md.suspension_rev"; columns="event_type,source_slot,suspend_timing";
                        values="left(row_key,1),substr(row_key,3),canonical->>'suspend_timing'";
                    }
                    case "minute" -> {
                        target="md.minute_rev"; columns="minute_end_at,open_px,high_px,low_px,close_px,volume_shares,amount_cny,quantity_missing_reason,session_code";
                        values="row_key::timestamptz," + ohlc + ",(canonical->>'vol')::numeric,(canonical->>'amount')::numeric," + amounts + ",canonical->>'session_code'";
                    }
                    default -> throw new IllegalArgumentException("Unknown market dataset");
                }
                db.update("INSERT INTO "+target+"("+header+","+columns+") SELECT "+keys+","+values+join,
                    release,batch,received,validated);
                if (dataset.equals("minute")) {
                    updateMinuteCoverage(source);
                    db.update("""
                        INSERT INTO md.minute_change(trade_date,release_id,item_no,shard_id,instrument_id,minute_end_at)
                        SELECT i.trade_date,?,row_number() OVER (PARTITION BY i.trade_date ORDER BY i.symbol,i.row_key),r.shard_id,r.instrument_id,row_key::timestamptz
                        """ + join,release);
                }
            }
        }
        if (java.util.Set.of("daily","adj_factor","suspend_d","trade_cal","idx_mins","stk_limit").contains(dataset)) {
            db.update("""
                INSERT INTO md.source_projection(endpoint,symbol,trade_date,row_key,release_id,source,batch_id,payload,is_retracted)
                SELECT dataset,symbol,trade_date,row_key,?,?,?,payload,is_retracted FROM pg_temp.md_incoming
                """,release,source,batch);
        }
        db.update("""
            INSERT INTO md.fact_head(dataset,symbol,trade_date,row_key,source,canonical,is_retracted)
            SELECT dataset,symbol,trade_date,row_key,?,canonical,is_retracted FROM pg_temp.md_incoming
            ON CONFLICT(dataset,symbol,trade_date,row_key) DO UPDATE SET source=excluded.source,
                canonical=excluded.canonical,is_retracted=excluded.is_retracted
            """,source);
    }

    /** Maintain one bitmap per source/stock/day, including when another source supersedes a bar. */
    private void updateMinuteCoverage(String source) {
        db.update("""
            WITH delta AS (
                SELECT ?::text AS source,i.symbol,i.trade_date,
                       CASE WHEN i.is_retracted THEN B'0'::bit(240)
                            ELSE md.trading_minute_bit(i.row_key::timestamptz) END AS added,
                       md.trading_minute_bit(i.row_key::timestamptz) AS touched
                FROM pg_temp.md_incoming i
                UNION ALL
                SELECT h.source,i.symbol,i.trade_date,B'0'::bit(240),md.trading_minute_bit(i.row_key::timestamptz)
                FROM pg_temp.md_incoming i JOIN md.fact_head h USING(dataset,symbol,trade_date,row_key)
                WHERE h.source<>?
            ), masks AS (
                SELECT source,trade_date,symbol,bit_or(added) AS added,bit_or(touched) AS touched
                FROM delta GROUP BY source,trade_date,symbol
            )
            INSERT INTO md.feed_minute_coverage(source,trade_date,symbol,slots)
            SELECT m.source,m.trade_date,m.symbol,(coalesce(c.slots,B'0'::bit(240)) & ~m.touched) | m.added
            FROM masks m LEFT JOIN md.feed_minute_coverage c USING(source,trade_date,symbol)
            ON CONFLICT(source,trade_date,symbol) DO UPDATE SET slots=excluded.slots
            """,source,source);
    }

    // Both callers provide fixed SELECT clauses; symbols always arrive through a stage or a bound JSON parameter.
    void register(String selection, Object... parameters) {
        db.update("INSERT INTO md.instrument(symbol) "+selection+" ON CONFLICT(symbol) DO NOTHING",parameters);
        db.update("""
            INSERT INTO md.instrument_route(instrument_id,route_symbol,shard_id)
            SELECT ins.instrument_id,ins.symbol,md.symbol_shard_v1(ins.symbol)
            FROM (
            """ + selection + """
            ) AS requested(symbol) JOIN md.instrument ins USING(symbol)
            WHERE NOT EXISTS (SELECT FROM md.instrument_route r WHERE r.instrument_id=ins.instrument_id)
            """,parameters);
    }
}

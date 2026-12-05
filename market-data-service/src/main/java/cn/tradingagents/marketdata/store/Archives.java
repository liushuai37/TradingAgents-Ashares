package cn.tradingagents.marketdata.store;

import java.time.LocalDate;
import org.springframework.jdbc.core.JdbcTemplate;

final class Archives {
    private final JdbcTemplate db;
    Archives(JdbcTemplate db) { this.db = db; }

    int update(String exchange, LocalDate from, LocalDate to, String symbolsJson, long release) {
        return update(exchange,from,to,symbolsJson,release,false);
    }

    void stageCorrections() {
        db.update("""
            INSERT INTO pg_temp.md_refresh_keys(symbol,trade_date)
            SELECT DISTINCT i.symbol,i.trade_date FROM pg_temp.md_incoming i
            WHERE EXISTS(SELECT FROM md.coverage_rev c WHERE c.symbol=i.symbol AND c.trade_date=i.trade_date)
            ON CONFLICT DO NOTHING
            """);
        db.update("""
            INSERT INTO pg_temp.md_refresh_keys(symbol,trade_date)
            SELECT DISTINCT c.symbol,c.trade_date FROM pg_temp.md_incoming i JOIN md.coverage_rev c
              ON i.dataset='trade_cal' AND i.trade_date=c.trade_date
               AND right(c.symbol,2)=CASE i.symbol WHEN 'SSE' THEN 'SH' WHEN 'SZSE' THEN 'SZ' ELSE 'BJ' END
            ON CONFLICT DO NOTHING
            """);
    }

    int refresh(long release) {
        record Range(String exchange,LocalDate from,LocalDate to,String symbols) {}
        var affected=db.query("""
            SELECT CASE right(symbol,2) WHEN 'SH' THEN 'SSE' WHEN 'SZ' THEN 'SZSE' ELSE 'BSE' END AS exchange,
                   min(trade_date),max(trade_date),jsonb_agg(DISTINCT symbol)::text
            FROM pg_temp.md_refresh_keys GROUP BY 1
            """,(r,i)->new Range(r.getString(1),r.getObject(2,LocalDate.class),r.getObject(3,LocalDate.class),r.getString(4)));
        int changed=0;
        for(var scope:affected) changed+=update(scope.exchange,scope.from,scope.to,scope.symbols,release,true);
        return changed;
    }

    private int update(String exchange,LocalDate from,LocalDate to,String symbolsJson,long release,boolean onlyCorrections) {
        String filter=onlyCorrections ? " WHERE EXISTS (SELECT FROM pg_temp.md_refresh_keys k WHERE k.symbol=u.symbol AND k.trade_date=d.trade_date) " : "";
        // Requested identities and calendar dates define coverage; absent bars are never synthesized.
        int inserted=db.update("""
            WITH days AS (
              SELECT trade_date,CASE WHEN NOT is_retracted THEN (canonical->>'is_open')='1' END AS open FROM md.fact_head
              WHERE dataset='trade_cal' AND symbol=? AND trade_date BETWEEN ? AND ?
            ), universe AS (
              SELECT DISTINCT value AS symbol FROM jsonb_array_elements_text(?::jsonb)
            ), suspensions AS (
              SELECT h.symbol,h.trade_date,bool_and(left(row_key,2)='S:' AND canonical->>'suspend_timing'='') AS full_day
              FROM md.fact_head h JOIN universe u USING(symbol)
              WHERE dataset='suspend_d' AND NOT is_retracted AND trade_date BETWEEN ? AND ? GROUP BY h.symbol,h.trade_date
            ), candidates AS (
              SELECT u.symbol,d.trade_date, CASE WHEN d.open IS NULL THEN 'calendar_unknown' WHEN NOT d.open THEN 'closed'
                WHEN quote.symbol IS NOT NULL THEN 'quoted' WHEN s.full_day THEN 'suspended' ELSE 'pending_daily' END AS status,
                coalesce(s.full_day,false) AND quote.symbol IS NOT NULL AS conflict
              FROM days d CROSS JOIN universe u
              LEFT JOIN md.fact_head quote ON quote.dataset='daily' AND quote.row_key='' AND NOT quote.is_retracted
                AND quote.symbol=u.symbol AND quote.trade_date=d.trade_date
              LEFT JOIN suspensions s ON s.symbol=u.symbol AND s.trade_date=d.trade_date
            """ + filter + """
            )
            INSERT INTO md.coverage_rev(symbol,trade_date,release_id,status,conflict)
            SELECT c.symbol,c.trade_date,?,c.status,c.conflict FROM candidates c LEFT JOIN LATERAL (
              SELECT status,conflict FROM md.coverage_rev h WHERE h.symbol=c.symbol AND h.trade_date=c.trade_date
              ORDER BY release_id DESC LIMIT 1
            ) prev ON true WHERE (c.status,c.conflict) IS DISTINCT FROM (prev.status,prev.conflict)
            """,exchange,from,to,symbolsJson,from,to,release);
        return inserted + db.update("""
            WITH latest AS (
                SELECT DISTINCT ON(symbol,trade_date) symbol,trade_date,status,conflict
                FROM md.coverage_rev WHERE trade_date BETWEEN ? AND ? AND right(symbol,2)=?
                ORDER BY symbol,trade_date,release_id DESC
            ), checked AS (
                SELECT l.*, l.status='quoted' AND f.symbol IS NULL AS missing_factor
                FROM latest l LEFT JOIN md.fact_head f ON f.dataset='adj_factor' AND f.symbol=l.symbol
                     AND f.trade_date=l.trade_date AND f.row_key='' AND NOT f.is_retracted
            ), summaries AS (
                SELECT trade_date, CASE WHEN bool_and(status='closed') THEN 'closed'
                    WHEN bool_or(status='calendar_unknown') THEN 'calendar_unknown'
                    WHEN count(*) FILTER (WHERE status='pending_daily' OR missing_factor)=0
                    THEN 'archived' ELSE 'pending_daily' END AS status,
                    jsonb_build_object('expected',count(*),'quoted',count(*) FILTER(WHERE status='quoted'),
                    'suspended',count(*) FILTER(WHERE status='suspended'),'pending',count(*) FILTER(WHERE status='pending_daily' OR missing_factor),
                    'conflicts',count(*) FILTER(WHERE conflict),
                    'pendingSymbols',coalesce(jsonb_agg(symbol ORDER BY symbol) FILTER(WHERE status='pending_daily' OR missing_factor),'[]'::jsonb),
                    'missingFactorSymbols',coalesce(jsonb_agg(symbol ORDER BY symbol) FILTER(WHERE missing_factor),'[]'::jsonb),
                    'conflictSymbols',coalesce(jsonb_agg(symbol ORDER BY symbol) FILTER(WHERE conflict),'[]'::jsonb)) AS details
                FROM checked GROUP BY trade_date
            )
            INSERT INTO md.archive_day_rev(exchange,trade_date,release_id,status,details)
            SELECT ?,s.trade_date,?,s.status,s.details FROM summaries s LEFT JOIN LATERAL (
              SELECT status,details FROM md.archive_day_rev h WHERE h.exchange=? AND h.trade_date=s.trade_date
              ORDER BY release_id DESC LIMIT 1
            ) prev ON true WHERE (s.status,s.details) IS DISTINCT FROM (prev.status,prev.details)
            """,from,to,switch(exchange){case "SSE"->"SH";case "SZSE"->"SZ";case "BSE"->"BJ";default->throw new IllegalArgumentException("Invalid exchange");},
                exchange,release,exchange);
    }

    void seal(LocalDate day,long release) {
        boolean ready = Boolean.TRUE.equals(db.queryForObject("""
            WITH archives AS (
              SELECT DISTINCT ON(exchange) exchange,status FROM md.archive_day_rev
              WHERE trade_date=? ORDER BY exchange,release_id DESC
            ), minute_exchanges AS (
              SELECT DISTINCT CASE right(symbol,2) WHEN 'SH' THEN 'SSE' WHEN 'SZ' THEN 'SZSE' ELSE 'BSE' END AS exchange
              FROM md.fact_head WHERE dataset='minute' AND trade_date=?
            )
            SELECT EXISTS(SELECT FROM archives WHERE status='archived')
              AND NOT EXISTS (SELECT FROM archives WHERE status NOT IN ('archived','closed'))
              AND NOT EXISTS (SELECT exchange FROM minute_exchanges EXCEPT SELECT exchange FROM archives WHERE status='archived')
            """,Boolean.class,day,day));
        if (!ready) throw new IllegalStateException("Official daily archive is incomplete");
        db.update("""
            INSERT INTO md.minute_day(trade_date,state,sealed_release) VALUES (?,'sealed',?)
            ON CONFLICT(trade_date) DO UPDATE SET state='sealed',sealed_release=excluded.sealed_release
            WHERE md.minute_day.state='open'
            """,day,release);
    }
}

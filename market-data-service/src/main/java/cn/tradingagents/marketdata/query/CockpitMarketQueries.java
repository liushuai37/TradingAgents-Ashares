package cn.tradingagents.marketdata.query;

import cn.tradingagents.marketdata.http.MarketHttpProperties;
import cn.tradingagents.marketdata.query.bo.CockpitQuery;
import java.time.*;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

/** A market cross-section uses a single publication prefix and a single database snapshot. */
@Service
@ConditionalOnProperty(name=MarketHttpProperties.ENABLED, matchIfMissing=true)
public class CockpitMarketQueries {
    private static final ZoneId SHANGHAI=ZoneId.of("Asia/Shanghai");
    private static final List<String> BENCHMARKS=List.of("000001.SH","399001.SZ","399006.SZ","000300.SH","000688.SH","899050.BJ");
    private final NamedParameterJdbcTemplate sql;

    public CockpitMarketQueries(NamedParameterJdbcTemplate sql) { this.sql=sql; }

    @Transactional(readOnly=true,isolation=Isolation.REPEATABLE_READ)
    public Map<String,Object> snapshot(CockpitQuery request) {
        LocalDate day=request.tradeDate();
        var known=request.knownAt();
        var local=known.atZoneSameInstant(SHANGHAI);
        var time=day.equals(local.toLocalDate()) ? local.toLocalTime() : LocalTime.MAX;
        var bind=new MapSqlParameterSource("day",day).addValue("known",known).addValue("clock",time)
                .addValue("afterClose",!time.isBefore(LocalTime.of(15,0))).addValue("codes",BENCHMARKS);
        var head=sql.queryForMap("""
            SELECT h.epoch::text,p.release_id,p.visibility_observed_at FROM md.publish_head h CROSS JOIN LATERAL (
                SELECT min(release_id) AS blocked FROM md.publication WHERE release_id<=h.release_id
                  AND (visibility_observed_at IS NULL OR visibility_observed_at>:known)
            ) fence CROSS JOIN LATERAL (
                SELECT max(release_id) release_id,max(visibility_observed_at) visibility_observed_at FROM md.publication
                WHERE release_id<=h.release_id AND (fence.blocked IS NULL OR release_id<fence.blocked)
            ) p WHERE singleton
            """,bind);
        var result=new LinkedHashMap<String,Object>();
        result.put("tradeDate",day.toString());
        result.put("knownAt",known.toInstant().toString());
        result.put("dataVersion",head.get("release_id")==null ? null : head.get("epoch")+":"+head.get("release_id"));
        result.put("availableAt",head.get("visibility_observed_at")==null ? null :
                   ((java.sql.Timestamp)head.get("visibility_observed_at")).toInstant().toString());
        bind.addValue("w",head.get("release_id")==null ? -1L : head.get("release_id"));
        result.put("calendar",sql.queryForList(DATES+" SELECT venue,d::text,prior::text,is_open,prior_source FROM dates ORDER BY venue",bind));
        result.put("daily",sql.queryForList(UNIVERSE+DAILY,bind));
        result.put("closeReceipts",sql.queryForList(DATES+CLOSE_RECEIPTS,bind));
        result.put("minutes",sql.queryForList(UNIVERSE+MINUTE_SOURCE+MINUTES,bind));
        result.put("latest",sql.queryForList(UNIVERSE+MINUTE_SOURCE+LATEST,bind));
        result.put("indices",sql.queryForList(DATES+INDICES,bind));
        result.put("indexMinutes",sql.queryForList(INDEX_MINUTES,bind));
        return result;
    }

    // Published trades on consecutive calendar dates also prove adjacency; never jump over an unobserved date.
    private static final String DATES="""
      WITH observed_days AS (
        SELECT DISTINCT ex.venue,r.trade_date FROM md.market_close_receipt r
        CROSS JOIN (VALUES('SH'),('SZ'),('BJ')) ex(venue)
        WHERE dataset='daily' AND trade_date BETWEEN CAST(:day AS date)-1 AND CAST(:day AS date)
          AND available_at<=:known AND release_id<=:w AND epoch=(SELECT epoch FROM md.publish_head WHERE singleton)
          AND (r.venue_counts->ex.venue->>'included')::integer>0
      ), dates AS (
        SELECT ex.venue,CAST(:day AS date) d,
               coalesce((c.payload->>'pretrade_date')::date,
                   CASE WHEN o.trade_date IS NOT NULL AND coalesce(c.payload->>'is_open','1')='1' THEN p.trade_date END) prior,
               coalesce(c.payload->>'is_open'='1', CASE WHEN o.trade_date IS NOT NULL THEN true END) is_open,
               CASE WHEN c.payload->>'pretrade_date' IS NOT NULL THEN 'trade_cal'
                    WHEN o.trade_date IS NOT NULL AND p.trade_date IS NOT NULL AND coalesce(c.payload->>'is_open','1')='1'
                    THEN 'consecutive_traded_dates' END prior_source
        FROM (VALUES('SH','SSE'),('SZ','SZSE'),('BJ','BSE')) ex(venue,exchange)
        LEFT JOIN LATERAL (
          SELECT payload,is_retracted FROM md.source_projection
          WHERE endpoint='trade_cal' AND symbol=ex.exchange AND trade_date=:day AND release_id<=:w
          ORDER BY release_id DESC LIMIT 1
        ) c ON NOT c.is_retracted
        LEFT JOIN observed_days o ON o.venue=ex.venue AND o.trade_date=CAST(:day AS date)
        LEFT JOIN observed_days p ON p.venue=ex.venue AND p.trade_date=CAST(:day AS date)-1
      )
      """;
    // Use the registered in-market A-share population at each observation date; exclude B shares, test codes and indices.
    private static final String UNIVERSE=DATES+"""
      , dates2 AS (SELECT venue,d,true today FROM dates UNION ALL SELECT venue,prior,false FROM dates WHERE prior IS NOT NULL AND prior<d),
      listing AS (
        SELECT DISTINCT ON (l.instrument_id) l.instrument_id,i.symbol,l.list_date,l.delist_date,l.is_retracted
        FROM md.instrument_listing_rev l JOIN md.instrument i USING(instrument_id)
        WHERE l.release_id<=:w AND i.symbol ~ '^[0-9]{6}[.](SH|SZ|BJ)$'
          AND i.symbol !~ '^(900[0-9]{3}[.]SH|200[0-9]{3}[.]SZ)$' ORDER BY l.instrument_id,l.release_id DESC
      ), catalog AS (
        SELECT d.*,l.instrument_id,l.symbol,true catalogued FROM listing l JOIN dates2 d ON right(l.symbol,2)=d.venue
        WHERE NOT l.is_retracted AND l.list_date<=d.d AND (l.delist_date IS NULL OR l.delist_date>=d.d)
      ), active AS (
        SELECT i.instrument_id,d.d FROM dates2 d JOIN md.coverage_rev c ON c.trade_date=d.d
        JOIN md.instrument i ON i.symbol=c.symbol WHERE c.release_id<=:w AND c.status IN ('quoted','suspended')
            AND (NOT d.today OR :afterClose)
        UNION SELECT m.instrument_id,d.d FROM dates2 d JOIN md.minute_rev m ON m.trade_date=d.d
        WHERE m.release_id<=:w AND (m.minute_end_at AT TIME ZONE 'Asia/Shanghai')::time<=:clock
            AND NOT m.is_retracted
      ), universe AS (
        SELECT * FROM catalog UNION ALL
        SELECT d.*,a.instrument_id,i.symbol,false FROM active a JOIN md.instrument i USING(instrument_id)
          JOIN dates2 d ON d.d=a.d AND d.venue=right(i.symbol,2)
        WHERE i.symbol ~ '^[0-9]{6}[.](SH|SZ|BJ)$' AND i.symbol !~ '^(900[0-9]{3}[.]SH|200[0-9]{3}[.]SZ)$'
          AND NOT EXISTS(SELECT FROM listing l WHERE l.instrument_id=a.instrument_id AND
                         (l.list_date IS NOT NULL OR l.is_retracted))
      )
      """;
    private static final String DAILY="""
      , facts AS (
        SELECT u.*,CASE WHEN NOT q.is_retracted THEN q.payload END bar,
               CASE WHEN s.seen>0 THEN coalesce(s.full_day,false)
                    ELSE coalesce(NOT cv.conflict AND cv.status='suspended',false) END susp,
               CASE WHEN NOT t.is_retracted THEN t.payload END lim
        FROM universe u LEFT JOIN LATERAL (
          SELECT payload,is_retracted FROM md.source_projection WHERE endpoint='daily' AND symbol=u.symbol
          AND trade_date=u.d AND release_id<=:w AND (NOT u.today OR :afterClose) ORDER BY release_id DESC LIMIT 1
        ) q ON true LEFT JOIN LATERAL (
          SELECT status,conflict FROM md.coverage_rev WHERE symbol=u.symbol AND trade_date=u.d AND release_id<=:w
          AND (NOT u.today OR :afterClose) ORDER BY release_id DESC LIMIT 1
        ) cv ON true LEFT JOIN LATERAL (
          SELECT count(*) seen, bool_and(left(row_key,2)='S:' AND coalesce(payload->>'suspend_timing','')='')
                 FILTER(WHERE NOT is_retracted) full_day FROM (
            SELECT DISTINCT ON(row_key) row_key,payload,is_retracted FROM md.source_projection
            WHERE endpoint='suspend_d' AND symbol=u.symbol AND trade_date=u.d AND release_id<=:w
              AND (NOT u.today OR :afterClose) ORDER BY row_key,release_id DESC
          ) revisions
        ) s ON true LEFT JOIN LATERAL (
          SELECT payload,is_retracted FROM md.source_projection WHERE endpoint='stk_limit' AND symbol=u.symbol
          AND trade_date=u.d AND release_id<=:w ORDER BY release_id DESC LIMIT 1
        ) t ON true
      ), prices AS (
        SELECT *, (bar->>'close')::numeric px,coalesce((bar->>'pre_close')::numeric,(lim->>'pre_close')::numeric) ref,
          (bar->>'vol')::numeric vol,(bar->>'amount')::numeric amt,(lim->>'up_limit')::numeric hi,(lim->>'down_limit')::numeric lo
        FROM facts
      )
      SELECT venue,today,CASE WHEN bool_and(catalogued) THEN count(*) END listed,count(px) quoted,count(*) FILTER(WHERE susp AND px IS NULL) suspended,
        count(*) FILTER(WHERE susp AND px IS NOT NULL) suspension_conflicts,
        count(*) FILTER(WHERE px>ref) up,count(*) FILTER(WHERE px<ref) down,count(*) FILTER(WHERE px=ref) flat,
        count(px*ref) classified, count(*) FILTER(WHERE px=hi) uplim,count(*) FILTER(WHERE px=lo) downlim,
        count(px*hi) hicount,count(px*lo) locount,
        CASE WHEN count(vol)=count(px) THEN sum(vol) END volume,
        CASE WHEN count(amt)=count(px) THEN sum(amt)*1000 END amount
      FROM prices GROUP BY venue,today
      """;
    private static final String MINUTE_SOURCE="""
      , rev AS (
        SELECT DISTINCT ON(m.instrument_id,m.trade_date,m.minute_end_at) u.venue,u.today,u.symbol,m.instrument_id,
        m.minute_end_at,m.close_px,m.volume_shares,m.amount_cny,m.is_retracted,
        to_char(m.minute_end_at AT TIME ZONE 'Asia/Shanghai','HH24:MI') hm
        FROM md.minute_rev m JOIN universe u ON u.instrument_id=m.instrument_id AND u.d=m.trade_date
        WHERE m.release_id<=:w AND (m.minute_end_at AT TIME ZONE 'Asia/Shanghai')::time<=:clock
        ORDER BY m.instrument_id,m.trade_date,m.minute_end_at,m.release_id DESC
      ), minutes AS (SELECT * FROM rev WHERE NOT is_retracted)
      """;
    private static final String MINUTES="""
      SELECT venue,today,hm,count(*) observed,CASE WHEN count(volume_shares)=count(*) THEN sum(volume_shares)/100 END volume,
        CASE WHEN count(amount_cny)=count(*) THEN sum(amount_cny) END amount
      FROM minutes GROUP BY venue,today,hm ORDER BY hm
      """;
    private static final String LATEST="""
      , last AS (SELECT DISTINCT ON(instrument_id) * FROM minutes WHERE today ORDER BY instrument_id,minute_end_at DESC),
      priced AS (
        SELECT l.*,CASE WHEN NOT t.is_retracted THEN t.payload END lim FROM last l LEFT JOIN LATERAL (
          SELECT payload,is_retracted FROM md.source_projection
          WHERE endpoint='stk_limit' AND symbol=l.symbol AND trade_date=:day AND release_id<=:w ORDER BY release_id DESC LIMIT 1
        ) t ON true
      )
      SELECT venue,count(*) quoted,count(*) FILTER(WHERE close_px>(lim->>'pre_close')::numeric) up,
       count(*) FILTER(WHERE close_px<(lim->>'pre_close')::numeric) down,count(*) FILTER(WHERE close_px=(lim->>'pre_close')::numeric) flat,
       count(lim->>'pre_close') classified,count(lim->>'up_limit') hicount,count(lim->>'down_limit') locount,
       count(*) FILTER(WHERE close_px=(lim->>'up_limit')::numeric) uplim,count(*) FILTER(WHERE close_px=(lim->>'down_limit')::numeric) downlim
      FROM priced GROUP BY venue
      """;
    // A receipt can become visible after its items, even when publishing an unchanged batch.
    private static final String CLOSE_RECEIPTS="""
      , sessions AS (SELECT venue,d,true today FROM dates WHERE :afterClose
        UNION ALL SELECT venue,prior,false FROM dates WHERE prior IS NOT NULL AND prior<d)
      SELECT s.venue,s.today,s.d::text AS trade_date,
             to_char(r.available_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS available_at,
             r.received_rows,r.digest,r.epoch::text || ':' || r.release_id AS data_version,
             (r.venue_counts->s.venue->>'listed')::integer AS listed,
             (r.venue_counts->s.venue->>'included')::integer AS included,
             (r.venue_counts->s.venue->>'unmatched')::integer AS unmatched,
             (r.venue_counts->s.venue->>'catalogVerified')::boolean AS catalog_verified
      FROM sessions s CROSS JOIN LATERAL (
        SELECT * FROM md.market_close_receipt
        WHERE dataset='daily' AND trade_date=s.d AND available_at<=:known AND release_id<=:w
          AND epoch=(SELECT epoch FROM md.publish_head WHERE singleton)
        ORDER BY available_at DESC,job_key DESC LIMIT 1
      ) r ORDER BY s.venue,s.today DESC
      """;
    private static final String INDICES="""
      , idx AS (
        SELECT DISTINCT ON(i.trade_date,i.index_code) i.index_code,i.trade_date,i.close_px,i.source_pct_change,i.is_retracted
        FROM md.index_daily_rev i JOIN dates d ON d.venue=right(i.index_code,2)
        WHERE i.release_id<=:w AND i.kind='broad' AND i.index_code IN (:codes)
        AND (i.trade_date=d.prior OR (i.trade_date=d.d AND :afterClose))
        ORDER BY i.trade_date,i.index_code,i.release_id DESC
      ) SELECT index_code,trade_date=CAST(:day AS date) today,close_px,source_pct_change FROM idx WHERE NOT is_retracted
      """;
    private static final String INDEX_MINUTES="""
      SELECT symbol,to_char(row_key::timestamptz AT TIME ZONE 'Asia/Shanghai','HH24:MI') hm,(payload->>'close')::numeric close_px
      FROM (SELECT DISTINCT ON(symbol,row_key) symbol,row_key,payload,is_retracted FROM md.source_projection
        WHERE endpoint='idx_mins' AND symbol IN (:codes) AND trade_date=:day AND release_id<=:w AND row_key::timestamptz<=:known
        ORDER BY symbol,row_key,release_id DESC) s WHERE NOT is_retracted ORDER BY symbol,hm
      """;
}

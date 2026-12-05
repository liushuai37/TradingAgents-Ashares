package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.query.PublicationVisibility;
import cn.tradingagents.marketdata.query.bo.MinuteReceiptQuery;
import java.time.*;
import java.util.*;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

/** Receipts visible at one knowledge boundary. Queue plans and successful empty requests are not receipts. */
@Service
public class MinuteReceiptMonitor {
    static final int ON_TIME_SECONDS = 60;
    private final NamedParameterJdbcTemplate sql;
    public MinuteReceiptMonitor(NamedParameterJdbcTemplate sql) { this.sql = sql; }

    public record Report(String tradeDate, String knownAt, String dataVersion, String symbol, int listedStocks,
                         int unknownCalendarStocks, int dueMinutes, boolean historyExpired, boolean historyUnavailable, int onTimeThresholdSeconds,
                         List<Slot> rows) {}
    public record Slot(String minute, boolean due, Integer expected, Integer onTimeLive, Integer lateLive,
                       Integer repair, Integer historical, Integer unverified, int packetOnly, int unknownPacket,
                       Integer missing, int outsideExpected, Long maxLiveDelayMs, String firstPublishedAt, String endpoint) {}
    private record Fact(String endpoint, String round, String slot, Instant published) {}
    private record Key(String symbol,String minute) {}
    private static final String STOCK_CODE = """
        i.symbol ~ '^[0-9]{6}[.](SH|SZ|BJ)$' AND i.symbol !~ '^(900[0-9]{3}[.]SH|200[0-9]{3}[.]SZ)$'
        """;
    private static final String UNIVERSE = """
        WITH latest AS (
            SELECT DISTINCT ON(i.instrument_id) i.symbol,l.list_date,l.delist_date,l.is_retracted
            FROM md.instrument i JOIN md.instrument_listing_rev l USING(instrument_id)
            WHERE (CAST(:symbol AS text) IS NULL OR i.symbol=:symbol) AND l.release_id<=:w AND
        """ + STOCK_CODE + """
            ORDER BY i.instrument_id,l.release_id DESC
        ), dates AS (
            SELECT ex.venue,CASE WHEN c.is_retracted THEN NULL ELSE coalesce(c.is_open,CASE WHEN EXISTS (
                SELECT FROM md.market_close_receipt r WHERE r.trade_date=:day AND r.dataset='daily'
                AND r.available_at<=:known AND r.release_id<=:w AND r.epoch=(SELECT epoch FROM md.publish_head WHERE singleton)
                AND (r.venue_counts->ex.venue->>'included')::integer>0) THEN true END) END AS opened
            FROM (VALUES ('SH','SSE'),('SZ','SZSE'),('BJ','BSE')) ex(venue,exchange)
            LEFT JOIN LATERAL (SELECT is_open,is_retracted FROM md.calendar_rev WHERE exchange=ex.exchange AND trade_date=:day
                               AND release_id<=:w ORDER BY release_id DESC LIMIT 1) c ON true
        )
        SELECT l.symbol, d.opened,coalesce(s.full_day,c.status='suspended',false)
             AND NOT coalesce(c.conflict,false) AND c.status IS DISTINCT FROM 'quoted' AS suspended
        FROM latest l JOIN dates d ON right(l.symbol,2)=d.venue
        LEFT JOIN LATERAL (SELECT status,conflict FROM md.coverage_rev WHERE symbol=l.symbol AND trade_date=:day
                           AND release_id<=:w ORDER BY release_id DESC LIMIT 1) c ON true
        LEFT JOIN LATERAL (
            SELECT CASE WHEN count(*)>0 THEN coalesce(bool_and(left(row_key,2)='S:' AND
                   coalesce(payload->>'suspend_timing','')='') FILTER(WHERE NOT is_retracted),false) END AS full_day
            FROM (SELECT DISTINCT ON(row_key) row_key,payload,is_retracted FROM md.source_projection
                  WHERE endpoint='suspend_d' AND symbol=l.symbol AND trade_date=:day AND release_id<=:w
                  ORDER BY row_key,release_id DESC) versions
        ) s ON true
        WHERE NOT l.is_retracted AND l.list_date<=:day AND (l.delist_date IS NULL OR l.delist_date>=:day)
        """;
    private static final String VERSIONS = """
        WITH versions AS (
            SELECT m.instrument_id,i.symbol,m.minute_end_at,m.release_id,m.batch_id,m.is_retracted,
                   max(m.release_id) FILTER(WHERE m.is_retracted) OVER(PARTITION BY m.instrument_id,m.minute_end_at) withdrawn
            FROM md.minute_rev m JOIN md.instrument i USING(instrument_id)
            WHERE m.trade_date=:day AND m.minute_end_at<=:known AND m.release_id<=:w AND
        """ + STOCK_CODE;
    private static final String RECEIPTS = """
        ), first_active AS (
            SELECT DISTINCT ON (instrument_id,minute_end_at) * FROM versions
            WHERE NOT is_retracted AND release_id>coalesce(withdrawn,-1)
            ORDER BY instrument_id,minute_end_at,release_id
        ), visible AS (
            SELECT release_id,max(visibility_observed_at) OVER(ORDER BY release_id) available
            FROM md.publication WHERE release_id<=:w
        )
        SELECT f.symbol, to_char(f.minute_end_at AT TIME ZONE 'Asia/Shanghai','HH24:MI') hm,
               b.endpoint,j.round,j.slot,p.available
        FROM first_active f JOIN visible p USING(release_id) LEFT JOIN md.source_batch b USING(batch_id)
        LEFT JOIN md.feed_attempt a ON a.attempt_id=b.feed_attempt_id AND a.api=b.endpoint AND a.outcome='ok'
        LEFT JOIN md.feed_job j ON j.job_key=a.job_key AND j.source=b.source AND j.api=b.endpoint
             AND :day BETWEEN j.from_day AND j.to_day AND f.symbol=ANY(string_to_array(j.scope,','))
        """;

    @Transactional(readOnly=true,isolation=Isolation.REPEATABLE_READ)
    public Report read(MinuteReceiptQuery query) {
        var day = query.boundary().tradeDate();
        var known = query.boundary().knownAt();
        var params = new MapSqlParameterSource("day",day).addValue("known",known).addValue("symbol",query.symbol());
        var head = PublicationVisibility.head(sql,params);
        Object release = head.get("release_id");
        params.addValue("w",release == null ? -1L : release);
        String version = release == null ? null : head.get("epoch") + ":" + release;
        var retirement = sql.query("""
            SELECT coalesce(expiry_observed_at<=:known,false) FROM md.minute_day
            WHERE trade_date=:day AND state='expired'
            """,params,(rs,index)->rs.getBoolean(1));
        boolean unavailable = !retirement.isEmpty();
        boolean expired = unavailable && retirement.get(0);
        var eligible = new HashSet<String>();
        var calendarUnknown = new HashSet<String>();
        var listed = sql.query(UNIVERSE,params,(rs,index)->{
            String symbol = rs.getString("symbol");
            Boolean open = rs.getObject("opened",Boolean.class);
            if (open == null) calendarUnknown.add(symbol);
            else if (open && !rs.getBoolean("suspended")) eligible.add(symbol);
            return symbol;
        });
        int due = MinuteCollectionMonitor.dueMinutes(day,known.atZoneSameInstant(FeedTask.SHANGHAI));
        String minute = query.minute() == null ? null : query.minute().toString();
        if (minute == null && query.symbol() == null && due > 0) minute = MinuteCollectionMonitor.minuteLabel(due-1);
        var wanted = new LinkedHashMap<String,Integer>();
        for (int i = 0; i < 240; i++) {
            var hm = MinuteCollectionMonitor.minuteLabel(i);
            if (hm.equals(minute) || (minute == null && query.symbol() != null)) wanted.put(hm,i);
        }
        var facts = new HashMap<Key,Fact>();
        if (!unavailable && !wanted.isEmpty()) {
            String filter = "";
            if (minute != null) {
                filter += " AND m.minute_end_at=:slot";
                params.addValue("slot",day.atTime(LocalTime.parse(minute)).atZone(FeedTask.SHANGHAI).toOffsetDateTime());
            }
            if (query.symbol() != null) filter += """
                 AND i.symbol=:symbol AND m.shard_id=(SELECT shard_id FROM md.instrument_route JOIN md.instrument
                                                      USING(instrument_id) WHERE symbol=:symbol)
                """;
            sql.query(VERSIONS+filter+RECEIPTS,params,(RowCallbackHandler)rs->{
                var key = new Key(rs.getString("symbol"),rs.getString("hm"));
                facts.put(key,new Fact(rs.getString("endpoint"),rs.getString("round"),rs.getString("slot"),
                        rs.getObject("available",OffsetDateTime.class).toInstant()));
            });
        }
        // The history packet has a separate visibility clock and can outlive the canonical minute partition.
        var packets = new HashMap<Key,Instant>();
        var uncertain = new HashSet<String>();
        if (!wanted.isEmpty()) sql.query("""
            SELECT p.symbol,p.receipt_slots::text slots,min(p.visibility_observed_at) available
            FROM md.feed_minute_recovery p JOIN md.feed_attempt a USING(attempt_id)
            WHERE p.trade_date=:day AND p.visibility_observed_at<=:known AND p.row_count>0
            AND a.outcome='ok' AND a.api='stk_mins' AND (CAST(:symbol AS text) IS NULL OR p.symbol=:symbol)
            AND p.symbol ~ '^[0-9]{6}[.](SH|SZ|BJ)$' AND p.symbol !~ '^(900[0-9]{3}[.]SH|200[0-9]{3}[.]SZ)$'
            GROUP BY p.symbol,p.receipt_slots
            """,params,(RowCallbackHandler)rs->{
                String stock = rs.getString("symbol"), bits = rs.getString("slots");
                if (bits == null) { uncertain.add(stock); return; }
                Instant available = rs.getObject("available",OffsetDateTime.class).toInstant();
                wanted.forEach((hm,index)->{
                    if (bits.charAt(index)=='1') packets.merge(new Key(stock,hm),available,
                            (a,b)->a.isBefore(b)?a:b);
                });
            });
        var rows = new ArrayList<Slot>();
        for (var entry : wanted.entrySet()) {
            String hm = entry.getKey();
            boolean isDue = entry.getValue()<due;
            var close = day.atTime(LocalTime.parse(hm)).atZone(FeedTask.SHANGHAI).toInstant();
            var received = new HashSet<String>();
            int onTime=0,late=0,repair=0,historical=0,unverified=0,packetOnly=0;
            Long maxDelay=null;
            String published=null,endpoint=null;
            for (var item : facts.entrySet()) {
                if (!hm.equals(item.getKey().minute())) continue;
                var f = item.getValue();
                received.add(item.getKey().symbol());
                if (query.symbol()!=null) { published=f.published().toString(); endpoint=f.endpoint(); }
                boolean realtime = "rt_min".equals(f.endpoint()) || "rt_min_daily".equals(f.endpoint());
                Duration delay = Duration.between(close,f.published());
                if (realtime && "closed".equals(f.round()) && hm.equals(f.slot()) && !delay.isNegative()) {
                    if (delay.compareTo(Duration.ofSeconds(ON_TIME_SECONDS))<=0) onTime++; else late++;
                    maxDelay=maxDelay==null ? delay.toMillis() : Math.max(maxDelay,delay.toMillis());
                } else if ("stk_mins".equals(f.endpoint())) historical++;
                else if (realtime && f.round()!=null && (f.round().equals("gap") || f.round().equals("close-review") || f.round().equals("late")
                        || f.round().startsWith("miss-"))) repair++;
                else unverified++;
            }
            for (var packet : packets.entrySet()) {
                if (!hm.equals(packet.getKey().minute()) || !received.add(packet.getKey().symbol())) continue;
                packetOnly++;
                if (query.symbol()!=null) { published=packet.getValue().toString(); endpoint="stk_mins"; }
            }
            int unknown=(int) uncertain.stream().filter(s->eligible.contains(s) && !received.contains(s)).count();
            int covered=(int) received.stream().filter(eligible::contains).count();
            Integer expected=listed.isEmpty() || (eligible.isEmpty() && !calendarUnknown.isEmpty()) ? null :
                    Integer.valueOf(isDue ? eligible.size() : 0);
            Integer missing=unavailable || expected==null || !isDue ? null : expected-covered-unknown;
            rows.add(new Slot(hm,isDue,expected,unavailable?null:onTime,unavailable?null:late,unavailable?null:repair,
                    unavailable?null:historical,unavailable?null:unverified,packetOnly,unknown,missing,
                    received.size()-covered,maxDelay,published,endpoint));
        }
        return new Report(day.toString(),known.toInstant().toString(),version,query.symbol(),listed.size(),
                calendarUnknown.size(),due,expired,unavailable,ON_TIME_SECONDS,List.copyOf(rows));
    }
}

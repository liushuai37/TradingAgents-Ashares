package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.migration.V1__Sharded_market_facts;
import cn.tradingagents.marketdata.query.bo.MinuteReceiptQuery;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.HashMap;
import java.util.Map;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;
import static org.junit.jupiter.api.Assertions.*;

class MinuteReceiptMonitorTest {
    private static final LocalDate DAY=LocalDate.of(2015,3,3);
    private static final String CODE="600986.SH";
    private static final String SOURCE="receipts-test";
    private JdbcTemplate db;
    private MinuteReceiptMonitor monitor;
    private long release;
    private long stock;

    static OffsetDateTime time(String hm) { return OffsetDateTime.parse(DAY+"T"+hm+"+08:00"); }

    @Test void onlyWholeSessionMinutesAndExactStocksAreAccepted() {
        var params = new HashMap<>(Map.of("tradeDate",DAY.toString(),"knownAt",time("15:00").toString()));
        for (String hm : new String[]{"09:30","13:00","12:20","15:01","14:01:00"}) {
            params.put("minute",hm);
            assertThrows(RuntimeException.class,()->MinuteReceiptQuery.from(params));
        }
        params.put("minute","13:01");
        params.put("symbol","600986.sh");
        assertEquals(CODE,MinuteReceiptQuery.from(params).symbol());
        params.put("symbol","900001.SH");
        assertThrows(RuntimeException.class,()->MinuteReceiptQuery.from(params));
    }

    long publication(String observed) {
        ++release;
        db.update("INSERT INTO md.publication(release_id,changed_rows,visibility_observed_at) VALUES (?,1,?)",
                release,time(observed));
        db.update("UPDATE md.publish_head SET release_id=? WHERE singleton",release);
        return release;
    }

    long attempt(String api,String round,String slot,String stamp) {
        String key="minute-receipt-"+release+"-"+api+"-"+round+"-"+slot;
        db.update("""
            INSERT INTO md.feed_job(job_key,source,api,scope,from_day,to_day,round,slot,priority,state)
            VALUES (?,?,?,?,?,?,?,?,1,'done')
            """,key,SOURCE,api,CODE,DAY,DAY,round,slot);
        return db.queryForObject("""
            INSERT INTO md.feed_attempt(job_key,generation,api,account_alias,quota_group,started_at,finished_at,outcome)
            VALUES (?,1,?,'test','test',?,?,'ok') RETURNING attempt_id
            """,Long.class,key,api,time(stamp),time(stamp));
    }

    void bar(String hm,String stamp,String api,String round,boolean retracted) {
        long rev=publication(stamp);
        Long attemptId=round==null ? null : attempt(api,round,hm,stamp);
        long batch=db.queryForObject("""
            INSERT INTO md.source_batch(source,endpoint,received_at,validated_at,release_id,row_count,digest,feed_attempt_id)
            VALUES (?,?,?,?,?,1,'test',?) RETURNING batch_id
            """,Long.class,SOURCE,api,time(stamp),time(stamp),rev,attemptId);
        Integer price = retracted ? null : 1;
        db.update("""
            INSERT INTO md.minute_rev(shard_id,instrument_id,trade_date,minute_end_at,release_id,batch_id,received_at,
                   validated_at,is_retracted,open_px,high_px,low_px,close_px,volume_shares,amount_cny)
            VALUES (md.symbol_shard_v1(?),?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,CODE,stock,DAY,time(hm),rev,batch,time(stamp),time(stamp),retracted,price,price,price,price,price,price);
    }
    MinuteReceiptMonitor.Report snapshot(String at,String hm,String code) {
        var query=new HashMap<>(Map.of("tradeDate",DAY.toString(),"knownAt",time(at).toString()));
        if(hm!=null) query.put("minute",hm);
        if(code!=null) query.put("symbol",code);
        return monitor.read(MinuteReceiptQuery.from(query));
    }

    @Test @EnabledIfEnvironmentVariable(named="MARKET_FEED_TEST_URL",matches=".+")
    void onlyProvenVisibleClosedRequestsCountAsLive() throws Exception {
        var ds=new DriverManagerDataSource(System.getenv("MARKET_FEED_TEST_URL"),
                System.getenv("MARKET_FEED_TEST_USER"),System.getenv("MARKET_FEED_TEST_PASSWORD"));
        Flyway.configure().dataSource(ds).locations("classpath:db").table("marketdata_schema_history")
                .javaMigrations(new V1__Sharded_market_facts()).load().migrate();
        db=new JdbcTemplate(ds);
        monitor=new MinuteReceiptMonitor(new NamedParameterJdbcTemplate(db));
        new TransactionTemplate(new DataSourceTransactionManager(ds)).executeWithoutResult(tx->{
            tx.setRollbackOnly();
            // Give existing fixture releases a common prefix before this synthetic observation period.
            db.update("UPDATE md.publication SET visibility_observed_at=?",time("08:00"));
            release=db.queryForObject("SELECT max(release_id) FROM md.publication",Long.class);
            long directory=publication("09:00");
            stock=db.queryForObject("INSERT INTO md.instrument(symbol) VALUES (?) ON CONFLICT(symbol) DO UPDATE SET symbol=EXCLUDED.symbol RETURNING instrument_id",Long.class,CODE);
            db.update("INSERT INTO md.instrument_route VALUES (?,?,md.symbol_shard_v1(?)) ON CONFLICT DO NOTHING",stock,CODE,CODE);
            db.update("INSERT INTO md.instrument_listing_rev(instrument_id,release_id,exchange,list_date,is_retracted) VALUES (?,?,'SSE',date '2010-01-01',false)",stock,directory);
            db.update("INSERT INTO md.calendar_rev VALUES ('SSE',?,?,1,true,false)",DAY,directory);
            bar("09:31","09:31:12","rt_min_daily","closed",false);
            bar("09:31","09:32:10","rt_min_daily","gap",false); // correction keeps original availability
            bar("09:32","09:33:04","rt_min","closed",false);
            bar("09:33","09:33:05","rt_min_daily","late",false);
            bar("09:34","09:34:06","rt_min",null,false);
            bar("09:35","09:35:10","stk_mins",null,false);
            bar("09:31","09:36:02","rt_min",null,true);
            bar("09:31","09:36:04","stk_mins",null,false);
            assertEquals(1,snapshot("09:31:02","09:31",CODE).rows().get(0).missing());
            var onTime=snapshot("09:35:59","09:31",CODE).rows().get(0);
            assertEquals(1,onTime.onTimeLive());
            assertEquals(12_000L,onTime.maxLiveDelayMs());
            assertEquals(time("09:31:12").toInstant().toString(),onTime.firstPublishedAt());
            assertEquals(1,snapshot("09:36:03","09:31",CODE).rows().get(0).missing());
            assertEquals(1,snapshot("09:36:05","09:31",CODE).rows().get(0).historical());
            assertEquals(1,snapshot("09:36","09:32",CODE).rows().get(0).lateLive());
            assertEquals(1,snapshot("09:36","09:33",CODE).rows().get(0).repair());
            assertEquals(1,snapshot("09:36","09:34",CODE).rows().get(0).unverified());
            assertEquals(1,snapshot("09:36","09:35",null).rows().get(0).historical());
            assertEquals(240,snapshot("09:36",null,CODE).rows().size());
            var closedPacket=attempt("stk_mins","history","09:31/15:00","16:00");
            db.update("""
                INSERT INTO md.feed_minute_recovery(attempt_id,source,symbol,trade_date,minute_label,digest,row_count,receipt_slots,visibility_observed_at)
                VALUES (?,?,?,?,'end','test',1,md.trading_minute_bit(?),?)
                """,closedPacket,SOURCE,CODE,DAY,time("09:36"),time("16:01"));
            assertEquals(1,snapshot("16:00","09:36",CODE).rows().get(0).missing());
            var history=snapshot("16:01","09:36",CODE).rows().get(0);
            assertEquals(1,history.packetOnly());
            assertEquals(0,history.missing());
            assertNull(snapshot("08:55","09:36",CODE).rows().get(0).expected());
            long withdrawal=publication("16:05");
            db.update("INSERT INTO md.calendar_rev VALUES ('SSE',?,?,1,NULL,true)",DAY,withdrawal);
            var withdrawn=snapshot("16:06","09:32",CODE);
            assertEquals(1,withdrawn.unknownCalendarStocks());
            assertNull(withdrawn.rows().get(0).expected());
            assertNull(withdrawn.rows().get(0).missing());
            assertEquals(1,withdrawn.rows().get(0).outsideExpected());
            assertEquals(1,withdrawn.rows().get(0).lateLive());
            db.update("INSERT INTO md.minute_day(trade_date,state,expiry_observed_at) VALUES (?,'expired',?)",DAY,time("16:30"));
            var retrospective=snapshot("09:31:12","09:31",CODE);
            assertTrue(retrospective.historyUnavailable());
            assertFalse(retrospective.historyExpired());
            assertNull(retrospective.rows().get(0).missing());
            var expired=snapshot("17:00","09:36",CODE);
            assertTrue(expired.historyExpired());
            assertNull(expired.rows().get(0).onTimeLive());
            assertNull(expired.rows().get(0).missing());
            assertEquals(1,expired.rows().get(0).packetOnly());
        });
    }
}

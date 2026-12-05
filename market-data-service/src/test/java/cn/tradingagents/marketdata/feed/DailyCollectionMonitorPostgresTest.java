package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.migration.V1__Sharded_market_facts;
import java.net.URI;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.mock;

@EnabledIfEnvironmentVariable(named="MARKET_FEED_TEST_URL",matches=".+")
class DailyCollectionMonitorPostgresTest {
    static final LocalDate DAY = LocalDate.of(2022, 12, 5);
    static final String SYMBOL = "600993.SH", SOURCE = "monitor-fixture";
    private JdbcTemplate db;

    @Test void classifyOnlyReceiptsFromTheCoveringJobAndAttempt() throws java.io.IOException {
        var ds = new DriverManagerDataSource(System.getenv("MARKET_FEED_TEST_URL"),
                System.getenv("MARKET_FEED_TEST_USER"), System.getenv("MARKET_FEED_TEST_PASSWORD"));
        Flyway.configure().dataSource(ds).locations("classpath:db").table("marketdata_schema_history")
                .javaMigrations(new V1__Sharded_market_facts()).load().migrate();
        db = new JdbcTemplate(ds);
        var config = new FeedProperties(false,SOURCE,URI.create("https://api.tushare.pro"),false,
                2,3,65536,3,null,List.of(SYMBOL),"unverified",Map.of(),List.of(),Map.of());
        var monitor = new DailyCollectionMonitor(db, config, mock(FeedScheduler.class));
        new TransactionTemplate(new DataSourceTransactionManager(ds)).executeWithoutResult(tx -> {
            tx.setRollbackOnly();
            db.update("INSERT INTO md.instrument(symbol) VALUES (?) ON CONFLICT DO NOTHING", SYMBOL);
            db.update("""
                INSERT INTO md.instrument_listing_rev(instrument_id,exchange,list_date,is_retracted,release_id)
                SELECT instrument_id,'SSE',date '2010-01-01',false,1234567 FROM md.instrument WHERE symbol=?
                """, SYMBOL);
            db.update("""
                INSERT INTO md.calendar_rev VALUES ('SSE',?,1234567,1,true,false)
                """, DAY);
            db.update("INSERT INTO md.fact_head VALUES ('daily',?,?,'','import','{}',false)", SYMBOL, DAY);
            var empty = monitor.read(DAY);
            assertEquals("disabled", empty.feedState());
            assertEquals("due", empty.phase());
            assertEquals(1, empty.datasets().get(0).stored());
            assertEquals(1, empty.datasets().get(0).unplanned());
            assertEquals(0, empty.datasets().get(0).complete());
            var imported = monitor.readGroup(DAY, "daily", "", 0, 20);
            assertEquals(1L, imported.rows().get(0).stored());
            assertEquals(0L, imported.succeeded());
            assertNull(imported.rows().get(0).startedAt());
            assertNull(imported.elapsedMs());

            receipt("daily", "history", DAY.minusDays(3), 1);
            assertEquals(1,monitor.read(DAY).datasets().get(0).unverified());
            var history = monitor.readGroup(DAY, "daily", "", 0, 10, "unfinished");
            var unverified = history.rows().get(0);
            assertEquals("unverified", unverified.state());
            assertEquals("no_day_receipt", unverified.reason());
            assertEquals(0L, history.succeeded());
            assertEquals(0L, history.failed());
            assertEquals(unverified.attempts().get(0).finishedAt(), unverified.finishedAt());
            assertEquals(unverified.finishedAt(), history.finishedAt());
            assertEquals(2_000L, unverified.elapsedMs());
            assertEquals(2_000L, history.elapsedMs());
            receipt("daily", "eod", DAY, 0);
            receipt("suspend_d", "eod", DAY, 0);
            var rows = monitor.read(DAY).datasets();
            assertEquals(1, rows.get(0).missing()); // stale imported bar still exists
            assertEquals("no_daily_bar", rows.get(0).issues().get(0).reason());
            assertEquals(1, rows.get(2).complete());
            assertEquals(1, rows.get(2).noEvent());
            receipt("daily", "repair:1", DAY, 1);
            assertEquals(1, monitor.read(DAY).datasets().get(0).complete());
            var repaired = monitor.readGroup(DAY, "daily", "60099", 0, 10);
            var repairedStock = repaired.rows().get(0);
            assertEquals(1, repaired.expected());
            assertEquals(1L, repaired.succeeded());
            assertEquals(0L, repaired.failed());
            assertEquals(3, repairedStock.attemptCount());
            assertEquals(9_000L, repaired.elapsedMs());
            assertEquals(9_000L, repairedStock.elapsedMs());
            assertEquals("repair:1", repairedStock.attempts().get(0).round());
            assertEquals(2_000L, repairedStock.attempts().get(0).elapsedMs());
            assertEquals(DAY.minusDays(3) + "/" + DAY, repairedStock.attempts().get(2).slot());
            assertEquals("noEvent", monitor.readGroup(DAY, "suspend_d", SYMBOL, 0, 10).rows().get(0).state());
            assertEquals(repairedStock, monitor.readGroup(DAY, "daily", "", 0, 1, "success").rows().get(0));
            var noFailures = monitor.readGroup(DAY, "daily", "", 0, 1, "failed");
            assertEquals(0, noFailures.matchedSymbols());
            assertTrue(noFailures.rows().isEmpty());
            assertEquals(repaired.expected(), noFailures.expected());
            assertEquals(repaired.succeeded(), noFailures.succeeded());
            assertEquals(repaired.elapsedMs(), noFailures.elapsedMs());
            var offPage = monitor.readGroup(DAY, "daily", "", 1, 10);
            assertEquals(1, offPage.matchedSymbols());
            assertTrue(offPage.rows().isEmpty());
            var other = monitor.readGroup(DAY, "daily", "000", 0, 10);
            assertEquals(1L, other.succeeded());
            assertEquals(0, other.matchedSymbols());
            assertTrue(other.rows().isEmpty());
            db.update("UPDATE md.feed_job SET state='split' WHERE job_key='daily-repair:1'");
            assertEquals(1, monitor.read(DAY).datasets().get(0).missing());

            db.update("""
                INSERT INTO md.feed_job(job_key,source,api,scope,from_day,to_day,round,priority,state,reason)
                VALUES ('factor-blocked',?,'adj_factor',?,?,?,'eod',12,'blocked','no_authorized_account')
                """,SOURCE,SYMBOL,DAY,DAY);
            assertEquals("no_authorized_account",monitor.read(DAY).datasets().get(1).issues().get(0).reason());
            assertNull(monitor.readGroup(DAY, "adj_factor", SYMBOL, 0, 10).startedAt());
            assertEquals("blocked", monitor.readGroup(DAY, "adj_factor", SYMBOL, 0, 1, "unfinished").rows().get(0).state());
            var factorStart = OffsetDateTime.parse(DAY + "T16:05:13+08:00");
            db.update("""
                UPDATE md.feed_job SET state='running',lease_until=?,generation=1,reason=null
                WHERE job_key='factor-blocked'
                """, factorStart.plusSeconds(90));
            db.update("""
                INSERT INTO md.feed_attempt(job_key,generation,account_alias,quota_group,api,started_at)
                VALUES ('factor-blocked',1,'alias','quota','adj_factor',?)
                """, factorStart);
            var expiredGroup = monitor.readGroup(DAY, "adj_factor", "", 0, 10);
            var expired = expiredGroup.rows().get(0);
            assertEquals("lease_expired", expired.state());
            assertNull(expired.attempts().get(0).elapsedMs());
            assertNull(expired.elapsedMs());
            assertNull(expired.finishedAt());
            assertNull(expiredGroup.elapsedMs());
            assertNull(expiredGroup.finishedAt());
            db.update("UPDATE md.feed_job SET state='failed',reason='attempt_limit' WHERE job_key='factor-blocked'");
            db.update("UPDATE md.feed_attempt SET finished_at=?,outcome='lease_expired' WHERE job_key='factor-blocked'",
                    factorStart.plusSeconds(95));
            var failed = monitor.readGroup(DAY, "adj_factor", "", 0, 0);
            assertEquals(1L, failed.failed());
            assertEquals(95_000L, failed.elapsedMs());
            assertTrue(failed.rows().isEmpty());
            assertEquals("failed", monitor.readGroup(DAY, "adj_factor", "600", 0, 1, "failed").rows().get(0).state());
            assertEquals(0, monitor.readGroup(DAY, "adj_factor", "600", 0, 1, "unfinished").matchedSymbols());
            db.update("UPDATE md.fact_head SET is_retracted=true WHERE dataset='daily' AND symbol=? AND trade_date=?", SYMBOL, DAY);
            db.update("""
                INSERT INTO md.fact_head VALUES ('suspend_d',?,?,'S:','monitor-fixture','{"suspend_timing":""}',false)
                """, SYMBOL, DAY);
            receipt("suspend_d", "repair:1", DAY, 1);
            receipt("adj_factor", "repair:1", DAY, 0);
            for (String group : List.of("daily", "adj_factor")) {
                var suspended = monitor.readGroup(DAY, group, SYMBOL, 0, 1);
                assertEquals(1L, suspended.succeeded());
                assertEquals("suspended", suspended.rows().get(0).state());
                assertEquals(0L, suspended.rows().get(0).stored());
            }
            db.update("UPDATE md.calendar_rev SET is_open=false WHERE exchange='SSE' AND trade_date=? AND release_id=1234567", DAY);
            assertEquals("closed",monitor.read(DAY).phase());
            assertEquals(0,monitor.read(DAY).datasets().get(0).expected());
            db.update("UPDATE md.calendar_rev SET is_open=null,is_retracted=true WHERE exchange='SSE' AND trade_date=? AND release_id=1234567", DAY);
            assertEquals("calendar_unknown",monitor.read(DAY).phase());
            assertEquals(0L,monitor.readGroup(DAY, "daily", "", 0, 10).expected());
        });
    }

    private void receipt(String api,String round,LocalDate from,int rows) {
        String key=api+"-"+round;
        db.update("""
            INSERT INTO md.feed_job(job_key,source,api,scope,from_day,to_day,round,priority,state,reason,generation)
            VALUES (?,?,?,?,?,?,?,12,'done','ok',1)
            """,key,SOURCE,api,SYMBOL,from,DAY,round);
        int second = round.equals("eod") ? 3 : round.equals("history") ? 0 : 7;
        var start = OffsetDateTime.parse(DAY + "T16:05:00+08:00").plusSeconds(second);
        long attempt=db.queryForObject("""
            INSERT INTO md.feed_attempt(job_key,generation,account_alias,quota_group,api,outcome,started_at,finished_at)
            VALUES (?,1,'alias','quota',?,'ok',?,?) RETURNING attempt_id
            """,Long.class,key,api,start,start.plusSeconds(2));
        db.update("""
            INSERT INTO md.source_batch(source,endpoint,received_at,validated_at,release_id,row_count,digest,feed_attempt_id)
            VALUES (?,?,now(),now(),0,?,'fixture',?)
            """,SOURCE,api,rows,attempt);
    }
}

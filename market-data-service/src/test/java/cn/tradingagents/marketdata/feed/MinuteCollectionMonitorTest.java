package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.migration.V1__Sharded_market_facts;
import java.net.URI;
import java.time.*;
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
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.Mockito.*;

class MinuteCollectionMonitorTest {
    @Test void countsOnlyDueSessionMinutesAfterTheSchedulerGracePeriod() {
        LocalDate day=LocalDate.of(2026,12,2);
        for(var item:Map.of("09:31:01",0,"09:31:02",1,"10:00:05",30,"11:30:02",120,
                "12:45:00",120,"13:01:01",120,"13:01:02",121,"15:00:02",240).entrySet()){
            var now=day.atTime(LocalTime.parse(item.getKey())).atZone(FeedTask.SHANGHAI);
            assertEquals(item.getValue(),MinuteCollectionMonitor.dueMinutes(day,now));
        }
    }

    @Test @EnabledIfEnvironmentVariable(named="MARKET_FEED_TEST_URL",matches=".+")
    void committedBarsAndFailedSlotsAreCountedIndividuallyAcrossSharedRequests() throws java.io.IOException {
        var ds=new DriverManagerDataSource(System.getenv("MARKET_FEED_TEST_URL"),
                System.getenv("MARKET_FEED_TEST_USER"),System.getenv("MARKET_FEED_TEST_PASSWORD"));
        Flyway.configure().dataSource(ds).locations("classpath:db").table("marketdata_schema_history")
                .javaMigrations(new V1__Sharded_market_facts()).load().migrate();
        var db=new JdbcTemplate(ds);
        var day=LocalDate.of(2022,12,6);
        String source="minute-monitor-test", a="600991.SH", b="600992.SH";
        var config=new FeedProperties(false,source,URI.create("https://api.tushare.pro"),false,
                2,3,65536,3,null,List.of(a,b),"end",Map.of(),List.of(),Map.of());
        var scheduler=mock(FeedScheduler.class);
        when(scheduler.minutePollingPlan(anyMap(),anyMap())).thenAnswer(invocation ->
                MinutePollingPlan.calculate(config,List.of(),false,invocation.getArgument(0),invocation.getArgument(1)));
        var monitor=new MinuteCollectionMonitor(db,config,scheduler);
        new TransactionTemplate(new DataSourceTransactionManager(ds)).executeWithoutResult(tx->{
            tx.setRollbackOnly();
            for(String code:List.of(a,b)){
                db.update("INSERT INTO md.instrument(symbol) VALUES (?) ON CONFLICT DO NOTHING",code);
                db.update("""
                    INSERT INTO md.instrument_listing_rev(instrument_id,exchange,list_date,is_retracted,release_id)
                    SELECT instrument_id,'SSE',date '2010-01-01',false,1234567 FROM md.instrument WHERE symbol=?
                    """,code);
            }
            db.update("INSERT INTO md.calendar_rev VALUES ('SSE',?,1234567,1,true,false)",day);
            var unplanned=monitor.readGroup(day,a,0,1);
            assertEquals("disabled",unplanned.feedState());
            assertEquals("not_scheduled",unplanned.rows().get(0).reason());
            db.update("""
                INSERT INTO md.feed_minute_coverage VALUES (?,?,?,md.trading_minute_bit('2022-12-06 09:32+08'))
                """,source,day,a);
            db.update("""
                INSERT INTO md.feed_job(job_key,source,api,scope,from_day,to_day,slot,round,priority,state,generation)
                VALUES ('shared-minute-monitor',?,'rt_min',?,?,?,'09:32','closed',1,'done',1)
                """,source,a+","+b,day,day);
            db.update("""
                INSERT INTO md.feed_attempt(job_key,generation,account_alias,quota_group,api,started_at,finished_at,outcome)
                VALUES ('shared-minute-monitor',1,'example','common','rt_min',
                    '2022-12-06 09:32:02+08','2022-12-06 09:32:05+08','ok')
                """);
            db.update("""
                INSERT INTO md.feed_job(job_key,source,api,scope,from_day,to_day,slot,round,priority,state,reason)
                VALUES ('failed-minute-monitor',?,'rt_min_daily',?,?,?,'09:31/09:32','gap',24,'failed','attempt_limit')
                """,source,a,day,day);
            var all=monitor.readGroup(day,"",0,10);
            assertEquals(480,all.expected());
            assertEquals(1L,all.succeeded());
            assertEquals(1L,all.failed());
            assertEquals("09:31",all.rows().get(0).firstMissingMinute());
            assertEquals("09:32",all.rows().get(0).latestMinute());
            var failures=monitor.readGroup(day,"",0,5,"failed");
            assertEquals(List.of(a),failures.rows().stream().map(CollectionMonitorData.Stock::symbol).toList());
            assertEquals(1,failures.matchedSymbols());
            assertEquals(all.expected(),failures.expected());
            assertEquals(all.succeeded(),failures.succeeded());
            var only=monitor.readGroup(day,b,0,5);
            assertEquals(2,only.pollingPlan().listedStocks());
            assertEquals(2,only.pollingPlan().openStocks());
            assertEquals("disabled",only.pollingPlan().mode());
            assertEquals(480,only.expected());
            assertEquals(1,only.matchedSymbols());
            var stock=only.rows().get(0);
            assertEquals(0L,stock.succeeded());
            assertEquals("missing",stock.state());
            assertEquals(1,stock.attemptCount());
            assertEquals(3000L,stock.attempts().get(0).elapsedMs());
            assertEquals(3000L,stock.elapsedMs());
            assertTrue(monitor.readGroup(day,"",0,0).rows().isEmpty());
            db.update("INSERT INTO md.minute_day(trade_date,state,coverage_known) VALUES (?,'expired',false)",day);
            var expired=monitor.readGroup(day,"",0,1);
            assertEquals("expired",expired.phase());
            assertNull(expired.succeeded());
            assertNull(expired.rows().get(0).firstMissingMinute());
        });
    }
}

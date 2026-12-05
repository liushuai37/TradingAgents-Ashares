package cn.tradingagents.marketdata.store;

import cn.tradingagents.marketdata.migration.V1__Sharded_market_facts;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import static org.junit.jupiter.api.Assertions.*;

/** Opt-in regression against an explicitly supplied disposable PostgreSQL 17 instance. */
@EnabledIfEnvironmentVariable(named="MARKET_STORE_TEST_URL", matches=".+")
class MarketStorePostgresTest {
    JdbcTemplate db;
    MarketPublisher publisher;

    @Test void replayCorrectionsCoverageAndFencedRetention() throws Exception {
        var ds=new DriverManagerDataSource(System.getenv("MARKET_STORE_TEST_URL"),System.getenv("MARKET_STORE_TEST_USER"),
            System.getenv("MARKET_STORE_TEST_PASSWORD"));
        db=new JdbcTemplate(ds);
        String database = db.queryForObject("SELECT current_database()", String.class);
        assertTrue(database != null && database.matches("market_store_test(?:_[0-9a-f]{32})?"),
            "Use market_store_test or a dedicated market_store_test_<32 lowercase hex> database");
        Flyway.configure().dataSource(ds).locations("classpath:db").table("marketdata_schema_history")
            .javaMigrations(new V1__Sharded_market_facts()).load().migrate();
        db.execute("CREATE SEQUENCE IF NOT EXISTS public.store_test_cases");
        long ordinal=db.queryForObject("SELECT nextval('public.store_test_cases')",Long.class);
        var day=LocalDate.of(2000,1,1).plusDays(ordinal);
        String compact=day.format(DateTimeFormatter.BASIC_ISO_DATE);
        String first="601398.SH", second="600000.SH", source="pagination-fixture";
        List<String> symbols=List.of(first,second);
        publisher=new MarketPublisher(db,new ObjectMapper(),new DataSourceTransactionManager(ds));
        publisher.publish(source,"stock_basic",List.of(
            Map.of("ts_code","T600018.SH","exchange","SSE","list_status","D","list_date","20000719","delist_date","20061020"),
            Map.of("ts_code","600018.SH","exchange","SSE","list_status","L","list_date","20061026")));
        assertEquals(2,db.queryForObject("""
            SELECT count(DISTINCT instrument_id) FROM md.instrument_route
            WHERE route_symbol IN ('600018.SH','T600018.SH') AND shard_id=md.symbol_shard_v1(route_symbol)
            """,Integer.class));
        publisher.publish(source,"trade_cal",List.of(Map.of("cal_date",compact,"exchange","SSE","is_open","1")));
        var raw=new HashMap<>(Map.of("trade_date",compact,"ts_code",first,"open","9.10","low","9.0","high","9.2",
            "close","9.1","vol","1.20"));
        raw.put("token","sensitive-field-must-not-persist");
        long initial=publisher.publish(source,"daily",List.of(raw));
        raw.put("open","9.100");
        assertEquals(initial,publisher.publish(source,"daily",List.of(raw)));
        assertEquals("9.10",db.queryForObject("SELECT payload->>'open' FROM md.source_projection WHERE release_id=?",String.class,initial));
        assertFalse(db.queryForObject("SELECT jsonb_exists(payload,'token') FROM md.source_projection WHERE release_id=?",Boolean.class,initial));
        assertEquals(0,new java.math.BigDecimal("120").compareTo(
            db.queryForObject("SELECT volume_shares FROM md.daily_bar_rev WHERE trade_date=? AND release_id=?",java.math.BigDecimal.class,day,initial)));

        publisher.archiveDay("SSE",day,symbols);
        assertEquals("pending_daily",archiveStatus(day));
        publisher.publish(source,"adj_factor",List.of(Map.of("ts_code",first,"trade_date",compact,"adj_factor","1.0")));
        var intradayStop=Map.of("ts_code",second,"trade_date",compact,"suspend_type","S","suspend_timing","10:00-10:30");
        publisher.publishSuspensions(source,second,day,day,List.of(intradayStop),()->{});
        publisher.archiveDay("SSE",day,symbols);
        assertEquals("pending_daily",coverage(second,day)); // A timed stop cannot explain a whole missing session.
        long healed=publisher.publishSuspensions(source,second,day,day,
            List.of(Map.of("ts_code",second,"trade_date",compact,"suspend_type","S","suspend_timing","")),()->{});
        assertEquals("suspended",coverage(second,day));
        assertEquals(healed,db.queryForObject("SELECT max(release_id) FROM md.coverage_rev WHERE symbol=? AND trade_date=?",Long.class,second,day));
        long archive=publisher.archiveDay("SSE",day,symbols);
        assertEquals("suspended",coverage(second,day));
        assertEquals("archived",archiveStatus(day));
        assertEquals(archive,publisher.archiveDay("SSE",day,symbols));

        long closed=publisher.publish(source,"trade_cal",List.of(Map.of("exchange","SSE","cal_date",compact,"is_open","0")));
        assertEquals("closed",archiveStatus(day));
        assertEquals("closed",coverage(second,day));
        long unknown=publisher.publish(source,"trade_cal",List.of(Map.of("exchange","SSE","cal_date",compact,"is_retracted","true")));
        assertEquals("calendar_unknown",archiveStatus(day));
        assertEquals("calendar_unknown",coverage(second,day));
        long reopened=publisher.publish(source,"trade_cal",List.of(Map.of("exchange","SSE","cal_date",compact,"is_open","1")));
        assertTrue(archive<closed && closed<unknown && unknown<reopened);
        assertEquals("archived",archiveStatus(day));
        assertEquals("quoted",coverage(first,day));

        publisher.publish(source,"index_basic",List.of(Map.of("ts_code","000300.SH","name","沪深300","market","SSE")));
        publisher.publish(source,"index_classify",List.of(Map.of("index_code","801780.SI","industry_name","银行","level","L1","src","SW2021")));
        var indexQuote=new HashMap<>(Map.of("ts_code","000300.SH","trade_date",compact,"open","3200","high","3201",
            "low","3180","close","3188","vol","2","amount","3"));
        long broad=publisher.publish(source,"index_daily",List.of(indexQuote));
        assertEquals("lot",db.queryForObject("SELECT volume_unit FROM md.index_daily_rev WHERE release_id=?",String.class,broad));
        indexQuote.put("ts_code","801780.SI");
        long industry=publisher.publish(source,"sw_daily",List.of(indexQuote));
        assertEquals("10000_shares",db.queryForObject("SELECT volume_unit FROM md.index_daily_rev WHERE release_id=?",String.class,industry));
        var membership=new HashMap<>(Map.of("ts_code",first,"l1_code","801780.SI","in_date",compact,"out_date",""));
        long member=publisher.publish(source,"index_member_all",List.of(membership));
        membership.put("out_date",day.plusDays(3).format(DateTimeFormatter.BASIC_ISO_DATE));
        long exited=publisher.publish(source,"index_member_all",List.of(membership));
        assertTrue(broad<industry && industry<member && member<exited);
        assertEquals(1,db.queryForObject("SELECT count(*) FROM md.industry_member_rev WHERE release_id=? AND effective_to IS NULL",Integer.class,member));
        assertEquals(day.plusDays(3),db.queryForObject("SELECT effective_to FROM md.industry_member_rev WHERE release_id=?",LocalDate.class,exited));

        var minute=new HashMap<>(Map.of("ts_code",first,"trade_time",day+" 09:31:00","open","9","high","9",
            "low","9","close","9","vol","1","amount","9"));
        var other=new HashMap<>(minute);
        other.put("ts_code",second);
        long a=publisher.publish(source,"rt_min",List.of(minute,other));
        assertEquals(2,db.queryForObject("SELECT count(DISTINCT shard_id) FROM md.minute_change WHERE release_id=?",Integer.class,a));
        assertEquals(a,publisher.publish(source,"rt_min_daily",List.of(minute,other)));
        minute.put("vol","2");
        long b=publisher.publish(source,"rt_min_daily",List.of(minute));
        minute.put("vol","1.0");
        long again=publisher.publish(source,"rt_min",List.of(minute));
        assertTrue(a<b && b<again);
        long withdrawn=publisher.publish(source,"rt_min",List.of(Map.of("ts_code",first,"minute_end_at",day+" 09:31:00","is_retracted","true")));
        assertTrue(db.queryForObject("SELECT is_retracted FROM md.minute_rev WHERE release_id=?",Boolean.class,withdrawn));

        publisher.sealMinutes(day);
        assertThrows(IllegalStateException.class,()->publisher.publish(source,"rt_min",List.of(minute),()->db.update(
            "INSERT INTO md.minute_day(trade_date,state) VALUES (?,'open')",day.minusYears(90))));
        assertEquals(0,db.queryForObject("SELECT count(*) FROM md.minute_day WHERE trade_date=?",Integer.class,day.minusYears(90)));
        publisher.expireMinutes(day);
        publisher.expireMinutes(day);
        assertEquals("expired",db.queryForObject("SELECT state FROM md.minute_day WHERE trade_date=?",String.class,day));
        assertEquals(0,db.queryForObject("SELECT count(*) FROM md.minute_change WHERE trade_date=?",Integer.class,day));
        assertEquals(0,db.queryForObject("SELECT count(*) FROM md.minute_rev WHERE trade_date=?",Integer.class,day));
        // The historical monitor still distinguishes a retracted minute from another stock's published bar.
        assertEquals(0L,db.queryForObject("""
            SELECT bit_count(slots) FROM md.feed_minute_coverage WHERE trade_date=? AND source=? AND symbol=?
            """,Long.class,day,source,first));
        assertEquals(1L,db.queryForObject("""
            SELECT bit_count(slots) FROM md.feed_minute_coverage WHERE trade_date=? AND source=? AND symbol=?
            """,Long.class,day,source,second));
        assertEquals(128,db.queryForObject("SELECT count(*) FROM pg_inherits WHERE inhparent='md.minute_rev'::regclass",Integer.class));
        db.update("UPDATE md.publication SET visibility_observed_at=NULL WHERE release_id=?",withdrawn);
        publisher.recoverVisibility();
        assertEquals(1,db.queryForObject("SELECT count(*) FROM md.publication WHERE release_id=? AND visibility_observed_at IS NOT NULL",Integer.class,withdrawn));
        UUID epoch=db.queryForObject("SELECT epoch FROM md.publish_head",UUID.class);
        assertNotEquals(epoch,publisher.rotateEpoch());
        assertEquals(withdrawn,db.queryForObject("SELECT release_id FROM md.publish_head",Long.class));
    }

    String archiveStatus(LocalDate day) {
        return db.queryForObject("SELECT status FROM md.archive_day_rev WHERE trade_date=? ORDER BY release_id DESC LIMIT 1",String.class,day);
    }
    String coverage(String symbol,LocalDate day) {
        return db.queryForObject("SELECT status FROM md.coverage_rev WHERE symbol=? AND trade_date=? ORDER BY release_id DESC LIMIT 1",String.class,symbol,day);
    }
}

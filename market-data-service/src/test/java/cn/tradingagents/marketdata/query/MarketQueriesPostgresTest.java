package cn.tradingagents.marketdata.query;

import static org.junit.jupiter.api.Assertions.*;

import cn.tradingagents.marketdata.migration.V1__Sharded_market_facts;
import cn.tradingagents.marketdata.store.MarketPublisher;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import java.time.LocalDate;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/** Run with an empty disposable database. The existing application's database is explicitly rejected. */
@EnabledIfEnvironmentVariable(named = "MARKET_QUERY_TEST_URL", matches = ".+")
class MarketQueriesPostgresTest {
    static final String STOCK = "601398.SH";
    static final String OTHER = "600000.SH";
    static ObjectMapper json = JsonMapper.builder().findAndAddModules().build();
    static MarketQueries service;
    static MarketPublisher publisher;
    static JdbcTemplate db;

    @BeforeAll
    static void migrateScratchDatabase() throws Exception {
        var ds = new DriverManagerDataSource(System.getenv("MARKET_QUERY_TEST_URL"),
                System.getenv("MARKET_QUERY_TEST_USER"), System.getenv("MARKET_QUERY_TEST_PASSWORD"));
        db = new JdbcTemplate(ds);
        assertFalse(db.queryForObject("SELECT to_regnamespace('md') IS NOT NULL", Boolean.class),
                "MARKET_QUERY_TEST_URL must point at a fresh, empty test database");
        Flyway.configure().dataSource(ds).locations("classpath:db").javaMigrations(new V1__Sharded_market_facts())
                .load().migrate();
        service = new MarketQueries(db, json, "this-key-is-for-a-temporary-test-database");
        publisher = new MarketPublisher(db, json, new DataSourceTransactionManager(ds));
    }

    @Test
    void observedQuotesSurviveMissingCalendarButRespectRevisionsAndRetractions() {
        String stock = "920000.BJ";
        var first = new HashMap<>(quote("20251201", "8.5"));
        first.put("ts_code", stock);
        first.put("amount", "12.345");
        var second = new HashMap<>(first);
        second.put("trade_date", "20251202");
        publisher.publish("daily-test", "daily", List.of(first, second));
        var selection = Map.of("symbols", stock, "from", "2025-12-01", "to", "2025-12-02", "pageSize", "1");
        assertEquals(0, daily(selection).path("rows").size());
        var args = with(selection, "projection", "observed-bars-v1");
        var head = daily(args);
        assertEquals(stock, head.at("/rows/0/symbol").asText());
        assertEquals("12345", new java.math.BigDecimal(head.at("/rows/0/bar/amountCny").asText()).stripTrailingZeros().toPlainString());
        assertFalse(head.at("/rows/0/barAvailableAt").asText().isBlank());
        String frozen = head.path("dataVersion").asText();
        publisher.publish("daily-test", "daily", List.of(Map.of("ts_code", stock, "trade_date", "20251202", "is_retracted", "true")));
        var pinned = daily(with(args, "cursor", head.path("nextCursor").asText()));
        assertEquals("2025-12-02", pinned.at("/rows/0/tradeDate").asText());
        assertEquals(frozen, pinned.path("dataVersion").asText());
        assertTrue(daily(args).path("nextCursor").isNull());
        assertThrows(QueryException.class, () -> daily(with(args, "symbols", STOCK + "," + stock)));
    }

    @Test
    void cockpitJoinsOnlyVisibleScopedObservationsAtBothClocks() {
        String day="20241112", prior="20241111", index="000001.SH";
        for(String symbol:List.of(STOCK,"900001.SH"))
            publisher.publish("cockpit","stock_basic",List.of(Map.of("ts_code",symbol,"name","X","list_date","20061027","exchange","SSE","list_status","L")));
        publisher.publish("cockpit","trade_cal",List.of(Map.of("exchange","SSE","cal_date",day,"pretrade_date",prior,"is_open","1")));
        publisher.publish("cockpit","daily",List.of(Map.of("ts_code",STOCK,"trade_date",day,"open","6","high","8","low","6","close","8","pre_close","7","vol","11","amount","0.3")));
        publisher.publish("cockpit","stk_limit",List.of(Map.of("ts_code",STOCK,"trade_date",day,"pre_close","7","up_limit","8","down_limit","6")));
        publisher.publish("cockpit","idx_mins",List.of(Map.of("ts_code",index,"minute_end_at","2024-11-12T10:08:00+08:00","open","9","high","9","low","9","close","9")));
        publisher.publish("cockpit","rt_min",List.of(Map.of("ts_code",STOCK,"minute_end_at","2024-11-12T10:08:00+08:00","open","8","high","8","low","8","close","8","vol","200","amount","1600")));
        var market=new CockpitMarketQueries(new org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate(db));
        var observation=new cn.tradingagents.marketdata.query.bo.CockpitQuery(LocalDate.parse("2024-11-12"),java.time.OffsetDateTime.now());
        JsonNode result=json.valueToTree(market.snapshot(observation));
        var row=result.get("daily").findValues("today");
        assertFalse(row.isEmpty());
        var current=java.util.stream.StreamSupport.stream(result.get("daily").spliterator(),false)
                .filter(r->r.get("today").asBoolean()).findFirst().orElseThrow();
        assertEquals(1,current.get("listed").asInt()); assertEquals(1,current.get("up").asInt());
        assertEquals(1,current.get("uplim").asInt()); assertEquals(300,current.get("amount").intValue());
        assertEquals(2,result.at("/minutes/0/volume").intValue());
        assertEquals("10:08",result.at("/indexMinutes/0/hm").asText());
        publisher.publish("cockpit","idx_mins",List.of(Map.of("ts_code",index,"minute_end_at","2024-11-12T10:08:00+08:00","is_retracted","true")));
        assertEquals(result.get("indexMinutes"), json.valueToTree(market.snapshot(observation)).get("indexMinutes"));
        assertTrue(json.valueToTree(market.snapshot(new cn.tradingagents.marketdata.query.bo.CockpitQuery(
                observation.tradeDate(), java.time.OffsetDateTime.now()))).get("indexMinutes").isEmpty());
        assertTrue(json.valueToTree(market.snapshot(new cn.tradingagents.marketdata.query.bo.CockpitQuery(
                observation.tradeDate(), java.time.OffsetDateTime.parse("2024-11-12T09:31:00+08:00")))).get("daily").isEmpty());
    }

    @Test
    void dailySourceRevisionsRetainCorrectionsAndSkipUnrelatedPublications() {
        String day = "20250310";
        var request = Map.of("symbols", STOCK, "from", "2025-03-10", "to", "2025-03-10",
                "projection", "source-revisions-v1", "pageSize", "1");
        publisher.publish("source", "trade_cal", List.of(Map.of("exchange","SSE","cal_date",day,"is_open","1")));
        String initial = daily(request).at("/rows/0/dataVersion").asText();
        publisher.publish("source", "daily", List.of(quote(day, "3")));
        var other = new HashMap<>(quote(day, "4"));
        other.put("ts_code", OTHER);
        publisher.publish("source", "daily", List.of(other));
        publisher.publish("source", "daily", List.of(quote(day, "4")));
        var after = with(request, "afterVersion", initial);
        JsonNode first = daily(after);
        String upper = first.get("dataVersion").asText();
        publisher.publish("source", "daily", List.of(quote(day, "3")));
        JsonNode second = daily(with(after, "cursor", first.get("nextCursor").asText()));
        assertEquals(upper, second.at("/rows/0/dataVersion").asText());
        assertTrue(second.get("nextCursor").isNull());
        assertFalse(second.at("/rows/0/publishedAt").asText().isBlank());
        assertTrue(daily(with(with(after,"afterVersion",upper),"dataVersion",upper)).get("rows").isEmpty());
        assertEquals(daily(request).at("/rows/0/dataVersion"),
                daily(with(after, "afterVersion", upper)).at("/rows/0/dataVersion"));
        assertNotEquals(upper, daily(request).at("/rows/0/dataVersion").asText());
    }

    @Test
    void dailyProjectionAndArchivedBarsShareAPinnedVersion() {
        var days = List.of("20250106", "20250107", "20250108");
        publisher.publish("calendar-feed", "trade_cal", days.stream().map(day ->
                Map.of("exchange", "SSE", "cal_date", day, "is_open", "1")).toList());
        publisher.publish("stock-feed", "daily", List.of(quote("20250106", "3.4000")));
        publisher.publish("stock-feed", "adj_factor", days.stream().map(day ->
                Map.of("ts_code", STOCK, "trade_date", day, "adj_factor", "1.000")).toList());
        publisher.publish("stock-feed", "suspend_d", List.of(Map.of(
                "ts_code", STOCK, "trade_date", "20250107", "suspend_type", "S", "suspend_timing", "")));
        for (String day : days) publisher.archiveDay("SSE", LocalDate.parse(day, java.time.format.DateTimeFormatter.BASIC_ISO_DATE), List.of(STOCK));
        var args = Map.of("symbols", STOCK, "from", "2025-01-06", "to", "2025-01-08", "pageSize", "1");
        JsonNode first = daily(args);
        assertEquals("3.4", first.at("/rows/0/bar/open").asText());
        assertEquals("1000", first.at("/rows/0/bar/volumeShares").asText());
        assertEquals("stock-feed", first.at("/rows/0/barSource").asText());
        assertEquals("partial", first.at("/coverage/status").asText());
        assertEquals("2025-01-07", first.path("lastArchivedDate").asText());
        assertEquals("2025-01-06", first.path("lastQuotedDate").asText());
        String pinned = first.path("dataVersion").asText();
        publisher.publish("stock-feed", "daily", List.of(quote("20250106", "4.500")));
        JsonNode second = daily(with(args, "cursor", first.get("nextCursor").asText()));
        assertEquals(pinned, second.get("dataVersion").asText());
        assertEquals("suspended", second.at("/rows/0/coverage").asText());
        assertTrue(second.at("/rows/0/bar").isNull());
        assertEquals("1", second.at("/rows/0/adjFactor").asText());
        var projection = with(with(args, "projection", "source-tables-v1"), "dataVersion", pinned);
        JsonNode original = daily(with(projection, "part", "daily"));
        assertEquals("3.4000", original.at("/rows/0/open").asText());
        assertEquals("stock-feed", original.path("source").asText());
        var calendar = daily(with(projection, "part", "trade_cal"));
        assertEquals("calendar-feed", calendar.path("source").asText());
        assertEquals("20250106", calendar.at("/rows/0/cal_date").asText());
        String calendarCursor = calendar.path("nextCursor").asText();
        assertEquals("CURSOR_SCOPE_MISMATCH", assertThrows(QueryException.class, () ->
                daily(with(with(projection, "part", "adj_factor"), "cursor", calendarCursor))).getCode());
        assertEquals("CURSOR_SCOPE_MISMATCH", assertThrows(QueryException.class, () ->
                daily(with(with(with(projection, "part", "trade_cal"), "symbols", OTHER), "cursor", calendarCursor))).getCode());
        assertEquals("1.000", daily(with(projection, "part", "adj_factor")).at("/rows/0/adj_factor").asText());
        assertEquals("", daily(with(projection, "part", "suspend_d")).at("/rows/0/suspend_timing").asText());
        assertEquals("4.5", daily(args).at("/rows/0/bar/open").asText());
        var missingCalendar = daily(with(args, "to", "2025-01-10"));
        assertEquals(2, missingCalendar.at("/coverage/unknownCalendarStockDays").asInt());
        publisher.publish("calendar-feed", "trade_cal", List.of(Map.of(
                "exchange", "SSE", "cal_date", "20250110", "is_open", "1")));
        var late = daily(with(args, "to", "2025-01-10"));
        assertEquals(1, late.at("/coverage/unpublishedOpenStockDays").asInt());
        assertEquals(1, late.at("/coverage/unknownCalendarStockDays").asInt());
        var mixed = daily(with(args, "symbols", STOCK + ",600999.SH"));
        assertEquals("partial", mixed.at("/coverage/status").asText());
        assertEquals("unpublished", mixed.at("/coverage/bySymbol/600999.SH/status").asText());
        assertEquals(3, mixed.at("/coverage/bySymbol/600999.SH/unpublishedOpenStockDays").asInt());
    }

    @Test
    void indexPointsNativeUnitsAndBitemporalMemberships() {
        String broad = "000300.SH", sector = "801780.SI";
        publisher.publish("index-feed", "index_basic", List.of(Map.of("ts_code", broad, "name", "CSI 300", "market", "SSE")));
        publisher.publish("index-feed", "index_classify", List.of(Map.of("index_code", sector, "industry_name", "Banking",
                "level", "L1", "industry_code", "42", "src", "SW2021")));
        var range = Map.of("from","2025-01-06","to","2025-01-06","pageSize","1");
        var quote = Map.of("trade_date","20250106","open","1300","high","1400","low","1250","close","1375","vol","2","amount","3");
        publisher.publish("index-feed", "index_daily", List.of(with(quote,"ts_code",broad)));
        publisher.publish("index-feed", "sw_daily", List.of(with(with(quote,"ts_code",sector),"pct_change","-0.75")));
        JsonNode catalog = json.valueToTree(service.indices(Map.of("kind","sw_l1")));
        assertEquals(sector, catalog.at("/rows/0/indexCode").asText());
        JsonNode indices = json.valueToTree(service.indexDaily(range));
        assertEquals("lot", indices.at("/rows/0/volumeUnit").asText());
        assertEquals("index_points", indices.at("/rows/0/priceUnit").asText());
        JsonNode industry = json.valueToTree(service.indexDaily(with(range,"cursor",indices.get("nextCursor").asText())));
        assertEquals("10000_shares", industry.at("/rows/0/volumeUnit").asText());
        assertEquals("10000_CNY", industry.at("/rows/0/amountUnit").asText());
        assertEquals("-0.75", industry.at("/rows/0/reportedPctChange").asText());
        assertTrue(indices.at("/rows/0/reportedPctChange").isNull());
        var member = Map.of("ts_code",STOCK,"l1_code",sector,"in_date","20250101");
        publisher.publish("index-feed", "index_member_all", List.of(member));
        var asOf = Map.of("asOf","2025-02-01","symbols",STOCK);
        JsonNode original = json.valueToTree(service.industryMemberships(asOf));
        assertEquals(STOCK, original.at("/rows/0/symbol").asText());
        publisher.publish("index-feed", "index_member_all", List.of(with(member,"out_date","20250201")));
        JsonNode departed = json.valueToTree(service.industryMemberships(asOf));
        assertEquals(0,departed.get("rows").size());
        JsonNode overlap = json.valueToTree(service.industryMemberships(with(asOf,"from","2025-01-31")));
        assertEquals("2025-02-01",overlap.at("/rows/0/effectiveToExclusive").asText());
        JsonNode historical = json.valueToTree(service.industryMemberships(with(asOf,"asOf","2025-01-31")));
        assertEquals("2025-02-01", historical.at("/rows/0/effectiveToExclusive").asText());
        JsonNode oldView = json.valueToTree(service.industryMemberships(with(asOf,"dataVersion",original.path("dataVersion").asText())));
        assertTrue(oldView.at("/rows/0/effectiveToExclusive").isNull());
    }

    @Test
    void minuteChangesTrackExactRevisionsAcrossSymbolsAndPublicationPages() {
        var args = Map.of("symbols", STOCK, "tradeDate", "2025-01-09", "pageSize", "1");
        publisher.publish("minute-feed", "stk_mins", List.of(minute(STOCK, "09:31", "3"), minute(STOCK, "09:32", "3")));
        var first = minutes(args);
        assertTrue(first.get("resumeCursor").isNull());
        publisher.publish("minute-feed", "stk_mins", List.of(minute(STOCK, "09:31", "4"), minute(OTHER, "09:31", "8")));
        var baseline = minutes(with(args, "cursor", first.get("nextCursor").asText()));
        assertEquals(first.get("dataVersion"), baseline.get("dataVersion"));
        String resume = baseline.get("resumeCursor").asText();
        publisher.publish("minute-feed", "stk_mins", List.of(minute(STOCK, "09:31", "3")));
        publisher.publish("minute-feed", "stk_mins", List.of(Map.of("ts_code", STOCK, "trade_time",
                "2025-01-09 09:32:00", "is_retracted", "true")));
        var changes = with(args, "mode", "changes");
        var p1 = minutes(with(changes, "cursor", resume));
        assertEquals("correct", p1.at("/rows/0/operation").asText());
        assertEquals("4", p1.at("/rows/0/bar/open").asText());
        publisher.publish("minute-feed", "stk_mins", List.of(minute(STOCK, "09:33", "5")));
        var p2 = minutes(with(changes, "cursor", p1.get("nextCursor").asText()));
        assertEquals(p1.get("dataVersion"), p2.get("dataVersion"));
        assertEquals("3", p2.at("/rows/0/bar/open").asText());
        var p3 = minutes(with(changes, "cursor", p2.get("nextCursor").asText()));
        assertEquals("retract", p3.at("/rows/0/operation").asText());
        assertTrue(p3.at("/rows/0/bar").isNull());
        var p4 = minutes(with(changes, "cursor", p3.get("resumeCursor").asText()));
        assertEquals("insert", p4.at("/rows/0/operation").asText());
        assertEquals("minute-feed", p4.at("/rows/0/source").asText());
        assertEquals("stk_mins", p4.at("/rows/0/sourceEndpoint").asText());
        assertFalse(p4.at("/rows/0/availableAt").isNull());
        assertFalse(java.time.Instant.parse(p4.at("/rows/0/availableAt").asText()).isBefore(
                java.time.Instant.parse(p4.at("/rows/0/validatedAt").asText())));
        publisher.publish("minute-feed", "stk_mins", List.of(minute(OTHER, "09:34", "9")));
        var empty = minutes(with(changes, "cursor", p4.get("resumeCursor").asText()));
        assertEquals(0, empty.get("rows").size());
        assertNotEquals(p4.get("dataVersion"), empty.get("dataVersion"));
        assertEquals(2, minutes(with(args, "pageSize", "10")).get("rows").size());
        assertEquals("CURSOR_SCOPE_MISMATCH", assertThrows(QueryException.class,
                () -> minutes(with(with(changes, "symbols", OTHER), "cursor", resume))).getCode());
        var stale = with(args, "dataVersion", "19f4da39-c379-4a9c-8e40-29a0edbf9055:1");
        assertEquals(410, assertThrows(QueryException.class, () -> minutes(stale)).getStatus());
        long head = db.queryForObject("SELECT release_id FROM md.publish_head WHERE singleton",Long.class);
        db.update("UPDATE md.publication SET visibility_observed_at=NULL WHERE release_id=?",head);
        assertEquals(503, assertThrows(QueryException.class, () -> minutes(args)).getStatus());
        publisher.observe(head);
        assertTrue(minutes(args).path("availableAt").isTextual());
        db.update("UPDATE md.minute_day SET state='expired' WHERE trade_date=?::date", args.get("tradeDate"));
        var expired = assertThrows(QueryException.class, () -> minutes(with(changes, "cursor", resume)));
        assertEquals("CURSOR_EXPIRED", expired.getCode());
        assertEquals(args.get("tradeDate"), expired.getDetails().get("backfillTradeDate"));
    }

    private static Map<String, String> with(Map<String, String> args, String key, String value) {
        var copy = new HashMap<>(args);
        copy.put(key, value);
        return copy;
    }

    static JsonNode daily(Map<String,String> args) { return json.valueToTree(service.daily(args)); }
    static JsonNode minutes(Map<String,String> args) { return json.valueToTree(service.minutes(args)); }

    static Map<String,String> quote(String day, String price) {
        return Map.of("ts_code", STOCK, "trade_date", day, "open", price, "high", price, "low", price,
                "close", price, "vol", "10", "amount", "10");
    }
    static Map<String,String> minute(String symbol, String time, String price) {
        return Map.of("ts_code", symbol, "trade_time", "2025-01-09 " + time + ":00", "open", price,
                "high", price, "low", price, "close", price, "vol", "1000", "amount", "100");
    }
}

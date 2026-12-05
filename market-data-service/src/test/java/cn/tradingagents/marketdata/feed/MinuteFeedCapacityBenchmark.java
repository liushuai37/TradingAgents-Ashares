package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.migration.V1__Sharded_market_facts;
import cn.tradingagents.marketdata.store.MarketPublisher;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import io.opentelemetry.api.OpenTelemetry;
import java.net.URI;
import java.nio.file.Path;
import java.sql.Timestamp;
import java.time.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.mock.env.MockEnvironment;
import reactor.core.publisher.Mono;
import reactor.netty.http.server.HttpServer;

import static org.junit.jupiter.api.Assertions.*;

/** Opt in with scripts/benchmark_market_capacity.py --feed. No supplier credentials are used. */
@EnabledIfEnvironmentVariable(named="CAPACITY_REPORT", matches=".+")
class MinuteFeedCapacityBenchmark {
    static final LocalDate DAY = LocalDate.of(2026, 12, 2);
    static final Instant FIRST_END = DAY.atTime(9,31).atZone(FeedTask.SHANGHAI).toInstant();
    static final String SOURCE = "synthetic-minute-capacity";
    static final int STOCKS = 5582;
    final ObjectMapper json = new ObjectMapper();
    final AtomicInteger replayCalls = new AtomicInteger();

    @Test void measurePollingAndPublication() throws Exception {
        int port = Integer.parseInt(System.getenv("CAPACITY_PG_PORT"));
        int rpm = Integer.parseInt(System.getenv("CAPACITY_FEED_GROUP_RPM"));
        var pool = new HikariConfig();
        pool.setJdbcUrl("jdbc:postgresql://127.0.0.1:" + port + "/capacity_benchmark");
        pool.setUsername("capacity");
        pool.setMaximumPoolSize(12);
        try (var ds = new HikariDataSource(pool)) {
            var db = new JdbcTemplate(ds);
            assertFalse(db.queryForObject("SELECT to_regnamespace('md') IS NOT NULL", Boolean.class));
            Flyway.configure().dataSource(ds).locations("classpath:db")
                    .javaMigrations(new V1__Sharded_market_facts()).load().migrate();
            var transactions = new DataSourceTransactionManager(ds);
            var publisher = new MarketPublisher(db,json,transactions);
            seed(publisher);
            long before = bytes(db);
            var output = runReplay(db, transactions, publisher, rpm);
            output.put("databaseGrowthBytes", bytes(db) - before);
            output.put("postgres", db.queryForObject("SHOW server_version",String.class));
            output.put("java", System.getProperty("java.runtime.version"));
            json.writerWithDefaultPrettyPrinter().writeValue(Path.of(System.getenv("CAPACITY_REPORT")).toFile(),output);
        }
    }

    void seed(MarketPublisher publisher) {
        // Match the observed venue sizes of 2026-12-02; the codes and all OHLCV here are synthetic.
        List<Map<String,String>> names = new ArrayList<>();
        for (int i = 0; i < STOCKS; i++) {
            String venue = i < 2320 ? "SH" : i < 5225 ? "SZ" : "BJ";
            String exchange = FeedTask.exchange("000000." + venue);
            String code = String.format(Locale.ROOT,"%06d.%s", 100000 + i, venue);
            names.add(Map.of("ts_code",code, "name","容量演练", "list_status","L", "list_date","20240102", "exchange",exchange));
        }
        for (int start = 0; start < names.size(); start += 500)
            publisher.publish(SOURCE,"stock_basic",names.subList(start,Math.min(start+500,names.size())));
        for (String exchange : List.of("SSE","SZSE","BSE"))
            publisher.publish(SOURCE,"trade_cal",List.of(Map.of("exchange",exchange, "cal_date","20261202",
                    "is_open","1", "pretrade_date","20261201")));
    }

    Map<String,Object> runReplay(JdbcTemplate db, DataSourceTransactionManager transactions,
                                 MarketPublisher publisher, int rpm) throws Exception {
        // Bind first; start the market clock only once the reference directory and the endpoint are ready.
        var realClock = Clock.system(FeedTask.SHANGHAI);
        var reference = new java.util.concurrent.atomic.AtomicReference<Clock>();
        var mock = HttpServer.create().host("127.0.0.1").port(0).route(routes -> routes.post("/", (req,res) ->
                req.receive().aggregate().asString().flatMap(body -> {
                    try {
                        var rows = replay(body,reference.get());
                        return Mono.delay(Duration.ofMillis(40))
                                .then(res.header("Content-Type","application/json").sendString(Mono.just(rows)).then());
                    } catch (Exception ex) { return Mono.error(ex); }
                }))).bindNow();
        try {
            URI uri = URI.create("http://127.0.0.1:" + mock.port());
            var accounts = new LinkedHashMap<String,FeedProperties.Account>();
            for (String name : List.of("A","B")) {
                accounts.put("replay" + name, new FeedProperties.Account("REPLAY_" + name,uri,"shared-replay",
                        Set.of("rt_min","rt_min_daily"), 2, 120, 20000, rpm, 30000, Map.of()));
            }
            var config = new FeedProperties(true,SOURCE,uri,true,4,3,2097152,1,DAY,List.of("*"),"unverified",
                    accounts,List.of(), Map.of("rt_min","end","rt_min_daily","end"));
            var env = new MockEnvironment().withProperty("REPLAY_A","synthetic-a").withProperty("REPLAY_B","synthetic-b");
            var realStart = realClock.instant();
            var marketClock = Clock.offset(realClock,Duration.between(realStart,FIRST_END.plusSeconds(2)));
            reference.set(marketClock);
            var scheduler = new FeedScheduler(config,publisher,db,transactions,json,env,OpenTelemetry.noop(),marketClock);
            var origin = realStart.minusSeconds(2);  // wall-clock instant corresponding to 09:31:00 market time
            try {
                scheduler.start();
                // Stop admission just before another slot opens. Publications committed during shutdown
                // are included in final coverage but are never counted on time past their deadline.
                Thread.sleep(Math.max(0,Duration.between(realClock.instant(),origin.plusSeconds(120)).toMillis()));
            } finally { scheduler.stop(); }
            Map<String,Object> output = new LinkedHashMap<>();
            output.put("kind","two consecutive real-time-paced synthetic market minutes; local HTTP and private PostgreSQL");
            output.put("exchangeUniverse",Map.of("SH",2320,"SZ",2905,"BJ",357));
            output.put("stocksPerSlot",STOCKS);
            output.put("marketDate",DAY.toString());
            output.put("firstSlotWallClockEnd",origin.toString());
            Instant finished = realClock.instant();
            double seconds = Duration.between(origin,finished).toNanos() / 1_000_000_000d;
            output.put("finishedAt",finished.toString());
            output.put("windowSeconds",seconds);
            output.put("workers",4);
            output.put("accounts",2);
            output.put("sharedGroupCallsPerMinute",rpm);
            output.put("accountCallsPerMinute",120);
            output.put("upstreamDelayMillis",40);
            output.put("httpRequests",replayCalls.get());
            var slots = List.of(slot(db,0,origin),slot(db,1,origin));
            output.put("slots",slots);
            long quotes = slots.stream().mapToLong(s -> ((Number)s.get("unique_quotes")).longValue()).sum();
            assertTrue(quotes > 0, "Replay requests must produce published quotes");
            output.put("uniqueQuotesPerSecond",quotes / seconds);
            output.put("allSlotsCoveredBy60s",slots.stream()
                    .allMatch(s -> ((Number)s.get("quotes_by_60s")).intValue() == STOCKS));
            var attempts = db.queryForList("""
                    select api,account_alias,outcome,count(*) attempts from md.feed_attempt
                    group by api,account_alias,outcome order by api,account_alias,outcome""");
            output.put("attempts",attempts);
            output.put("minuteJobsAtStop",db.queryForList("""
                    select api,slot,state,reason,count(*) jobs from md.feed_job
                    where api in ('rt_min','rt_min_daily') group by api,slot,state,reason order by api,slot,state,reason"""));
            output.put("recordedGapsAtStop",db.queryForObject("select count(*) from md.feed_missing_minute",Integer.class));
            long succeeded = attempts.stream().filter(a -> "ok".equals(a.get("outcome")))
                    .mapToLong(a -> ((Number)a.get("attempts")).longValue()).sum();
            assertEquals(replayCalls.get(),succeeded,"Each successful replay response must complete an audited attempt");
            return output;
        } finally { mock.disposeNow(); }
    }

    String replay(String body, Clock clock) throws Exception {
        replayCalls.incrementAndGet();
        var request = json.readTree(body);
        String api = request.path("api_name").asText();
        if (!Set.of("rt_min","rt_min_daily").contains(api)) throw new IllegalArgumentException("unconfigured replay API");
        List<String> fields = List.of(request.path("fields").asText().split(","));
        var rows = new ArrayList<List<String>>();
        int latest = Math.min(1, (int)(Duration.between(FIRST_END,clock.instant()).toSeconds()/60));
        List<String> requested = List.of(request.path("params").path("ts_code").asText().split(","));
        if (requested.size() > (api.equals("rt_min") ? 100 : 1) || new HashSet<>(requested).size() != requested.size())
            throw new IllegalArgumentException("Replay request exceeds the endpoint's distinct-stock batch limit");
        for (String symbol : requested) {
            for (int slot = api.equals("rt_min_daily") ? 0 : latest; slot <= latest; slot++) {
                String time = DAY + " 09:" + (31+slot) + ":00";
                var values = Map.of("ts_code",symbol,"time",time,"open","10","high","10","low","10","close","10",
                        "vol","100","amount","1000");
                rows.add(fields.stream().map(values::get).toList());
            }
        }
        return json.writeValueAsString(Map.of("code",0,"data",Map.of("fields",fields,"items",rows)));
    }

    Map<String,Object> slot(JdbcTemplate db,int n,Instant origin) {
        String slotLabel = "09:" + (31 + n);
        var planned = db.queryForMap("""
                select count(distinct symbol) planned_symbols, count(distinct j.job_key) planned_batches
                from md.feed_job j cross join lateral unnest(string_to_array(j.scope, ',')) symbol
                where j.api='rt_min' and j.from_day=? and j.slot=? and j.round='closed'""", DAY, slotLabel);
        assertEquals(STOCKS, ((Number) planned.get("planned_symbols")).intValue());
        var breakdown = db.queryForList("""
                with stocks as (
                    select i.symbol, min(p.visibility_observed_at) first_seen,
                      min(p.visibility_observed_at) filter (where b.endpoint='rt_min') live_seen
                    from md.minute_rev m join md.source_batch b using(batch_id)
                    join md.publication p on p.release_id=m.release_id join md.instrument i using(instrument_id)
                    where m.minute_end_at=? and m.trade_date=? and not m.is_retracted
                    group by i.symbol
                ), elapsed as (
                    select right(symbol,2) venue, extract(epoch from first_seen-?::timestamptz) as seconds,
                           extract(epoch from live_seen-?::timestamptz) as live_seconds from stocks
                )
                select venue, count(*) unique_quotes, count(*) filter(where seconds<=60) quotes_by_60s,
                       count(*) filter(where live_seconds<=60) live_quotes_by_60s,
                       percentile_cont(0.95) within group(order by seconds) p95_seconds, max(seconds) last_seconds
                from elapsed group by grouping sets ((), (venue)) order by venue nulls first""",
                Timestamp.from(FIRST_END.plusSeconds(60L*n)),DAY,
                Timestamp.from(origin.plusSeconds(60L*n)),Timestamp.from(origin.plusSeconds(60L*n)));
        var metrics = breakdown.get(0);
        metrics.remove("venue");
        metrics.putAll(planned);
        var venues = breakdown.subList(1,breakdown.size());
        metrics.put("venues",venues);
        for (String key : List.of("unique_quotes","quotes_by_60s","live_quotes_by_60s")) {
            long venueTotal = venues.stream().mapToLong(row -> ((Number)row.get(key)).longValue()).sum();
            assertEquals(((Number)metrics.get(key)).longValue(),venueTotal);
        }
        int covered = ((Number)metrics.get("quotes_by_60s")).intValue();
        int live = ((Number)metrics.get("live_quotes_by_60s")).intValue();
        int published = ((Number)metrics.get("unique_quotes")).intValue();
        assertTrue(live <= covered && covered <= published && published <= STOCKS);
        metrics.put("minuteEnd",DAY + "T" + slotLabel + ":00+08:00");
        metrics.put("unpublishedAt60Seconds",STOCKS-covered);
        return metrics;
    }
    long bytes(JdbcTemplate db) { return db.queryForObject("select pg_database_size(current_database())",Long.class); }
}

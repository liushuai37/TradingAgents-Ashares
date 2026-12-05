package cn.tradingagents.marketdata.http;

import cn.tradingagents.marketdata.feed.DailyCollectionMonitor;
import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.feed.CollectionMonitorData;
import cn.tradingagents.marketdata.feed.MinuteCollectionMonitor;
import cn.tradingagents.marketdata.feed.MinuteReceiptMonitor;
import cn.tradingagents.marketdata.http.route.MarketRoute;
import cn.tradingagents.marketdata.query.MarketQueries;
import cn.tradingagents.marketdata.query.bo.DailyBarsQuery;
import cn.tradingagents.marketdata.query.bo.IndexCatalogQuery;
import cn.tradingagents.marketdata.query.bo.IndexDailyQuery;
import cn.tradingagents.marketdata.query.bo.IndustryMembershipQuery;
import cn.tradingagents.marketdata.query.bo.MinuteBarsQuery;
import cn.tradingagents.marketdata.query.bo.MinuteReceiptQuery;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.LocalDate;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.env.MockEnvironment;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class MarketHttpServerTest {
    private final HttpClient client = HttpClient.newHttpClient();

    @Test void bearerRoutesAndBoundedResponsesOverNetty() throws Exception {
        var config = new MockEnvironment().withProperty(MarketHttpProperties.HOST, "127.0.0.1")
                .withProperty(MarketHttpProperties.PORT, "0").withProperty(MarketHttpProperties.TOKEN, "local-test-reader")
                .withProperty(MarketHttpProperties.WORKERS, "1").withProperty(MarketHttpProperties.QUEUE_SIZE, "2")
                .withProperty(MarketHttpProperties.MAX_RESPONSE_BYTES, "1024");
        var queries = mock(MarketQueries.class);
        var feed = mock(FeedScheduler.class);
        var worker = new AtomicReference<String>();
        var day = LocalDate.of(2026, 12, 2);
        var monitor = mock(DailyCollectionMonitor.class);
        var minutes = mock(MinuteCollectionMonitor.class);
        var receipts = mock(MinuteReceiptMonitor.class);
        var receiptQuery = MinuteReceiptQuery.from(Map.of("tradeDate", day.toString(), "knownAt",
                "2026-12-02T07:01:00Z", "symbol", "601398.SH", "minute", "15:00"));
        when(receipts.read(receiptQuery)).thenReturn(new MinuteReceiptMonitor.Report(day.toString(),
                "2026-12-02T07:01:00Z", null, "601398.SH", 1, 0, 240, false, false, 60, java.util.List.of()));
        for (String dataset : java.util.List.of("daily", "adj_factor", "suspend_d", "minute")) {
            var group = new CollectionMonitorData.Group(dataset, day.toString(), "test", "now", "due",
                    "disabled", 1, 0L, 0L, null, null, null, 1, java.util.List.of());
            if ("minute".equals(dataset)) when(minutes.readGroup(day,"601398",0,0,"failed")).thenReturn(group);
            else when(monitor.readGroup(day,dataset,"601398",0,0,"failed")).thenReturn(group);
        }
        when(monitor.read(day)).thenReturn(new DailyCollectionMonitor.Report(day.toString(), "now",
                "test", "disabled", "due", "16:05", java.util.List.of(), java.util.List.of()));
        when(queries.daily(any(DailyBarsQuery.class))).thenAnswer(call -> {
            worker.set(Thread.currentThread().getName());
            return Map.of("value", "9.10");
        });
        when(queries.minutes(any(MinuteBarsQuery.class))).thenReturn("minutes");
        when(queries.indices(any(IndexCatalogQuery.class))).thenReturn("indices");
        when(queries.indexDaily(any(IndexDailyQuery.class))).thenReturn("index daily");
        when(queries.industryMemberships(any(IndustryMembershipQuery.class))).thenReturn("memberships");
        when(feed.minuteRecovery("601398.SH", day)).thenReturn(Map.of("state", "ready"));
        when(feed.requestMinuteRecovery("601398.SH", day.minusDays(1), day)).thenReturn(Map.of("state", "queued"));
        MarketHttpServer server;
        try (var context = new AnnotationConfigApplicationContext()) {
            context.setEnvironment(config);
            context.registerBean(io.opentelemetry.api.OpenTelemetry.class, io.opentelemetry.api.OpenTelemetry::noop);
            context.registerBean(cn.tradingagents.marketdata.telemetry.LocalMetricReader.class);
            context.registerBean(MarketQueries.class, () -> queries);
            context.registerBean(cn.tradingagents.marketdata.query.CockpitMarketQueries.class,
                    () -> mock(cn.tradingagents.marketdata.query.CockpitMarketQueries.class));
            context.registerBean(FeedScheduler.class, () -> feed);
            context.registerBean(DailyCollectionMonitor.class, () -> monitor);
            context.registerBean(MinuteCollectionMonitor.class, () -> minutes);
            context.registerBean(MinuteReceiptMonitor.class, () -> receipts);
            context.registerBean(JdbcTemplate.class, () -> mock(JdbcTemplate.class));
            context.registerBean(ObjectMapper.class, () -> new ObjectMapper());
            context.scan(MarketHttpServer.class.getPackageName());
            context.refresh();
            server = context.getBean(MarketHttpServer.class);
            String url = "http://127.0.0.1:" + server.localPort();
            assertEquals(401, get(url + "/health", false).statusCode());
            assertEquals(200, get(url + "/health", true).statusCode());
            String market = url + "/v1/market";
            String collection = market + "/daily-collection?tradeDate=" + day;
            assertEquals(401, get(collection, false).statusCode());
            assertTrue(get(collection, true).body().contains("\"feedState\":\"disabled\""));
            assertEquals(400, get(collection + "&extra=1", true).statusCode());
            String progress = market + "/collection-progress?tradeDate=" + day;
            String receiptUrl = market + "/minute-receipts?tradeDate=" + day + "&knownAt=2026-12-02T07:01:00Z&symbol=601398.SH";
            assertEquals(401, get(receiptUrl, false).statusCode());
            assertEquals(400, get(receiptUrl + "&minute=12:00", true).statusCode());
            assertTrue(get(receiptUrl + "&minute=15:00", true).body().contains("\"symbol\":\"601398.SH\""));
            for (String dataset : java.util.List.of("daily", "adj_factor", "suspend_d", "minute")) {
                assertTrue(get(progress + "&dataset=" + dataset + "&symbol=601398&limit=0&result=failed", true).body()
                        .contains("\"dataset\":\"" + dataset + "\""));
            }
            assertEquals(401, get(progress + "&dataset=minute", false).statusCode());
            assertEquals(400, get(progress + "&dataset=other", true).statusCode());
            assertEquals(400, get(progress + "&dataset=minute&result=other", true).statusCode());
            assertEquals(400, get(progress + "&dataset=daily&limit=51", true).statusCode());
            assertEquals(400, get(progress + "&dataset=daily&symbol=abc", true).statusCode());
            assertEquals(400, get(market + "/daily-collection?tradeDate=2026-02-30", true).statusCode());
            String daily = market + "/daily-bars?symbols=601398.SH&from=2026-12-01&to=2026-12-02";
            assertEquals(400, get(market + "/cockpit-market?tradeDate=2026-12-01", true).statusCode());
            assertEquals("{\"value\":\"9.10\"}", get(daily, true).body());
            assertTrue(worker.get().startsWith("market-jdbc-read-"));
            assertEquals(400, get(daily + "&symbols=601398.SH", true).statusCode());
            assertEquals(400, get(daily + "&extra=unknown", true).statusCode());
            when(queries.daily(any(DailyBarsQuery.class))).thenReturn("x".repeat(1100));
            assertEquals(413, get(daily, true).statusCode());
            assertEquals("\"minutes\"", get(market + "/intraday-minutes?tradeDate=" + day, true).body());
            assertEquals("\"indices\"", get(market + "/indices", true).body());
            assertEquals("\"index daily\"", get(market + "/index-daily-bars?from=2026-12-01&to=" + day, true).body());
            assertEquals("\"memberships\"", get(market + "/industry-memberships?asOf=" + day, true).body());
            String recovery = market + "/intraday-minutes/recovery?symbol=601398.SH";
            assertEquals("{\"state\":\"ready\"}", get(recovery + "&tradeDate=" + day, true).body());
            assertEquals("{\"state\":\"queued\"}", post(recovery + "&from=2026-12-01&to=" + day).body());
            assertEquals(400, post(recovery + "&tradeDate=" + day).statusCode());
            assertEquals(400, get(recovery + "&tradeDate=invalid", true).statusCode());
            assertEquals(404, get(url + "/missing", true).statusCode());
        }
        assertFalse(server.isRunning());
    }

    @Test void disablingHttpSkipsServerAndRouteDependencies() {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.setEnvironment(new MockEnvironment().withProperty(MarketHttpProperties.ENABLED, "false"));
            context.scan(MarketHttpServer.class.getPackageName());
            context.refresh();
            assertTrue(context.getBeansOfType(MarketHttpServer.class).isEmpty());
            assertTrue(context.getBeansOfType(MarketRoute.class).isEmpty());
        }
    }

    private HttpResponse<String> post(String url) throws Exception {
        var request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(10))
                .header("Authorization", "Bearer local-test-reader").POST(HttpRequest.BodyPublishers.noBody());
        return client.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> get(String url, boolean authorized) throws Exception {
        var request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(10));
        if (authorized) request.header("Authorization", "Bearer local-test-reader");
        return client.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }
}

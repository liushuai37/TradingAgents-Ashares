package cn.tradingagents.marketdata.http;

import cn.tradingagents.marketdata.http.route.MarketRoute;
import cn.tradingagents.marketdata.telemetry.LocalMetricReader;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator;
import io.opentelemetry.context.propagation.ContextPropagators;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.common.CompletableResultCode;
import io.opentelemetry.sdk.metrics.SdkMeterProvider;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.mock.env.MockEnvironment;
import static org.junit.jupiter.api.Assertions.*;

class MarketHttpTelemetryTest {
    private static final AttributeKey<String> ERROR = AttributeKey.stringKey("error.type");
    private static final AttributeKey<String> ROUTE = AttributeKey.stringKey("http.route");
    private static final AttributeKey<Long> STATUS = AttributeKey.longKey("http.response.status_code");
    private static final String TRACE = "00000000000000000000000000000042";
    private final HttpClient client = HttpClient.newHttpClient();

    @Test void exchangesPropagateTraceAndMeasureSuccessfulRejectedTimedOutAndAbandonedRequests() throws Exception {
        var spans = new LinkedBlockingQueue<SpanData>();
        var meter = new LocalMetricReader();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var route = new MarketRoute(MarketRoute.Method.GET, "/sample") {
            @Override public Object handle(Map<String,String> params) {
                if (params.containsKey("timeout")) throw new QueryTimeoutException("private detail");
                if (params.containsKey("block")) {
                    entered.countDown();
                    try { release.await(10, TimeUnit.SECONDS); }
                    catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                }
                return Span.current().getSpanContext().getTraceId();
            }
        };
        var config = new MockEnvironment().withProperty(MarketHttpProperties.HOST, "127.0.0.1")
                .withProperty(MarketHttpProperties.PORT, "0").withProperty(MarketHttpProperties.TOKEN, "private-token")
                .withProperty(MarketHttpProperties.WORKERS, "1").withProperty(MarketHttpProperties.QUEUE_SIZE, "2")
                .withProperty(MarketHttpProperties.MAX_RESPONSE_BYTES, "1024");
        try (var sdk = OpenTelemetrySdk.builder().setPropagators(ContextPropagators.create(W3CTraceContextPropagator.getInstance()))
                .setMeterProvider(SdkMeterProvider.builder().registerMetricReader(meter).build())
                .setTracerProvider(SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(exporter(spans))).build())
                .build()) {
            var server = new MarketHttpServer(List.of(route),new ObjectMapper(),config,sdk);
            server.start();
            try {
                URI base = URI.create("http://127.0.0.1:" + server.localPort());
                assertEquals("\"" + TRACE + "\"", request(base,"/sample?private=query",true).body());
                var success = next(spans);
                assertEquals(TRACE,success.getTraceId());
                assertEquals("0123456789abcdef", success.getParentSpanId());
                assertEquals(SpanKind.SERVER, success.getKind());
                assertEquals("GET /sample", success.getName());
                assertEquals(200L,success.getAttributes().get(STATUS));
                assertFalse(success.getAttributes().toString().contains("private"));
                assertEquals(401,request(base,"/sample",false).statusCode());
                assertEquals(StatusCode.UNSET,next(spans).getStatus().getStatusCode());
                assertEquals(404,request(base,"/private-unknown?private=query",true).statusCode());
                var missing = next(spans);
                assertEquals("GET",missing.getName());
                assertNull(missing.getAttributes().get(ROUTE));
                assertEquals(503,request(base,"/sample?timeout=true",true).statusCode());
                var timeout = next(spans);
                assertEquals("timeout",timeout.getAttributes().get(ERROR));
                assertEquals(StatusCode.ERROR,timeout.getStatus().getStatusCode());

                try (var socket = new Socket("127.0.0.1",server.localPort())) {
                    socket.setSoLinger(true,0);
                    socket.getOutputStream().write(("GET /sample?block=true HTTP/1.1\r\nHost: localhost\r\n"
                            + "Authorization: Bearer private-token\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                    assertTrue(entered.await(4,TimeUnit.SECONDS));
                    assertEquals(1,meter.snapshot().http().active());
                }
                var abandoned = next(spans);
                assertEquals(StatusCode.ERROR,abandoned.getStatus().getStatusCode());
                var stats = meter.snapshot().http();
                assertEquals(5,stats.requests());
                assertEquals(0,stats.active());
                assertEquals(2,stats.clientErrors());
                assertEquals(1,stats.serverErrors());
                assertTrue(stats.meanDurationMs() > 0);
            } finally {
                release.countDown();
                server.stop();
            }
        }
    }

    private HttpResponse<String> request(URI base, String path, boolean authorized) throws Exception {
        var request = HttpRequest.newBuilder(base.resolve(path)).header("traceparent",
                "00-" + TRACE + "-0123456789abcdef-01");
        if (authorized) request.header("Authorization","Bearer private-token");
        return client.send(request.build(),HttpResponse.BodyHandlers.ofString());
    }

    private static SpanData next(BlockingQueue<SpanData> spans) throws InterruptedException {
        var span = spans.poll(5,TimeUnit.SECONDS);
        assertNotNull(span, "Expected a finished server span");
        return span;
    }

    private static SpanExporter exporter(BlockingQueue<SpanData> spans) {
        return new SpanExporter() {
            public CompletableResultCode export(Collection<SpanData> batch) {
                spans.addAll(batch);
                return CompletableResultCode.ofSuccess();
            }
            public CompletableResultCode flush() { return CompletableResultCode.ofSuccess(); }
            public CompletableResultCode shutdown() { return CompletableResultCode.ofSuccess(); }
        };
    }
}

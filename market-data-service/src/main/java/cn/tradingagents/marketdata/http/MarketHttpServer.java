package cn.tradingagents.marketdata.http;

import cn.tradingagents.marketdata.http.route.MarketRoute;
import cn.tradingagents.marketdata.query.QueryException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.OpenTelemetry;
import io.netty.handler.codec.http.HttpHeaderNames;
import io.netty.handler.codec.http.QueryStringDecoder;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.BiFunction;
import org.reactivestreams.Publisher;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.core.env.Environment;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Scheduler;
import reactor.core.scheduler.Schedulers;
import reactor.netty.DisposableServer;
import reactor.netty.http.server.HttpServer;
import reactor.netty.http.server.HttpServerRequest;
import reactor.netty.http.server.HttpServerResponse;
import reactor.netty.http.server.HttpServerRoutes;
import reactor.netty.resources.LoopResources;

@MarketHttpComponent
public class MarketHttpServer implements SmartLifecycle {
    private static final Logger log = LoggerFactory.getLogger(MarketHttpServer.class);
    private final List<MarketRoute> handlers;
    private final ObjectMapper json;
    private final HttpTelemetry telemetry;
    private final Environment config;
    private final Object lifecycle = new Object();
    private volatile boolean accepting;
    private int inFlight;
    private byte[] expectedAuthorization;
    private int maxBytes;
    private Scheduler reads;
    private LoopResources loops;
    private DisposableServer server;

    public MarketHttpServer(List<MarketRoute> handlers, ObjectMapper json, Environment config) {
        this(handlers, json, config, OpenTelemetry.noop());
    }

    @org.springframework.beans.factory.annotation.Autowired
    public MarketHttpServer(List<MarketRoute> handlers, ObjectMapper json, Environment config, OpenTelemetry telemetry) {
        this.handlers = List.copyOf(handlers);
        this.json = json;
        this.config = config;
        this.telemetry = new HttpTelemetry(telemetry);
    }

    @Override public void start() {
        String host = config.getRequiredProperty(MarketHttpProperties.HOST);
        String token = config.getProperty(MarketHttpProperties.TOKEN, "");
        try {
            if (!InetAddress.getByName(host).isLoopbackAddress() && token.isBlank()) {
                throw new IllegalStateException("MARKET_READ_TOKEN is required for non-loopback binding");
            }
        } catch (java.net.UnknownHostException ex) {
            throw new IllegalArgumentException("Invalid " + MarketHttpProperties.HOST, ex);
        }
        expectedAuthorization = token.isBlank() ? null : ("Bearer " + token).getBytes(StandardCharsets.UTF_8);
        int workers = config.getRequiredProperty(MarketHttpProperties.WORKERS, Integer.class);
        int queueSize = config.getRequiredProperty(MarketHttpProperties.QUEUE_SIZE, Integer.class);
        maxBytes = config.getRequiredProperty(MarketHttpProperties.MAX_RESPONSE_BYTES, Integer.class);
        if (maxBytes < 1024) throw new IllegalArgumentException(MarketHttpProperties.MAX_RESPONSE_BYTES + " must be >= 1024");
        var factory = Executors.defaultThreadFactory();
        var executor = new ThreadPoolExecutor(workers, workers, 0, TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(queueSize), task -> {
                    Thread thread = factory.newThread(task);
                    thread.setName("market-jdbc-read-" + thread.getId());
                    return thread;
                });
        reads = Schedulers.fromExecutorService(executor);
        loops = LoopResources.create("market-http");
        try {
            server = HttpServer.create().runOn(loops).host(host)
                    .port(config.getRequiredProperty(MarketHttpProperties.PORT, Integer.class))
                    .route(this::registerRoutes)
                    .bindNow(Duration.ofSeconds(15));
            accepting = true;
            log.info("Market HTTP server listening on {}:{}", host, server.port());
        } catch (RuntimeException ex) {
            releaseResources();
            throw ex;
        }
    }

    private void registerRoutes(HttpServerRoutes routes) {
        var registered = new HashSet<MarketRoute.Endpoint>();
        for (MarketRoute handler : handlers) {
            var endpoint = handler.endpoint();
            if (!registered.add(endpoint)) {
                throw new IllegalStateException("Duplicate market route " + endpoint.method() + " " + endpoint.path());
            }
            BiFunction<HttpServerRequest, HttpServerResponse, Publisher<Void>> dispatch =
                    (req, res) -> telemetry.observe(req, res, endpoint.path(), exchange -> handle(req, res, handler, exchange));
            switch (endpoint.method()) {
                case GET -> routes.get(endpoint.path(), dispatch);
                case POST -> routes.post(endpoint.path(), dispatch);
            }
        }
        routes.route(req -> true, (req, res) -> telemetry.observe(req, res, null, exchange -> res.sendNotFound()));
    }

    private Mono<Void> handle(HttpServerRequest req, HttpServerResponse res, MarketRoute handler, HttpTelemetry.Exchange exchange) {
        String auth = req.requestHeaders().get(HttpHeaderNames.AUTHORIZATION, "");
        if (expectedAuthorization != null && !MessageDigest.isEqual(expectedAuthorization, auth.getBytes(StandardCharsets.UTF_8))) {
            res.header("WWW-Authenticate", "Bearer");
            return send(res, error(401, "UNAUTHORIZED"));
        }
        Map<String, String> params = new LinkedHashMap<>();
        try {
            new QueryStringDecoder(req.uri()).parameters().forEach((name, values) -> {
                if (values.size() != 1) throw new IllegalArgumentException();
                params.put(name, values.get(0));
            });
        } catch (IllegalArgumentException ex) {
            return send(res, error(400, "INVALID_PARAMETERS"));
        }
        synchronized (lifecycle) {
            if (!accepting) return send(res, error(503, "SHUTTING_DOWN"));
            inFlight++;
        }
        return Mono.fromCallable(exchange.context.wrap(() -> {
            byte[] bytes = json.writeValueAsBytes(handler.handle(params));
            if (bytes.length > maxBytes) return error(413, "PAGE_TOO_LARGE");
            return new Reply(200, bytes);
        })).subscribeOn(reads).doOnError(exchange::noteTimeout).onErrorResume(QueryException.class, ex ->
                Mono.just(jsonReply(ex.getStatus(), Map.of("code", ex.getCode(), "details", ex.getDetails()))))
          .onErrorResume(IllegalArgumentException.class, ex -> Mono.just(error(400, "INVALID_QUERY")))
          .onErrorResume(RejectedExecutionException.class, ex -> Mono.just(error(503, "READ_QUEUE_FULL")))
          .onErrorResume(cn.tradingagents.marketdata.telemetry.TelemetryUnavailable.class,
                  ex -> Mono.just(error(503, "TELEMETRY_DISABLED")))
          .onErrorResume(org.springframework.dao.DataAccessException.class, ex -> {
              log.warn("Market read failed ({})", ex.getClass().getSimpleName());
              return Mono.just(error(503, "DATABASE_UNAVAILABLE"));
          }).onErrorResume(Exception.class, ex -> {
              log.error("Market request processing failed ({})", ex.getClass().getSimpleName());
              return Mono.just(error(500, "INTERNAL_ERROR"));
          }).flatMap(reply -> send(res, reply)).doFinally(signal -> {
              synchronized (lifecycle) { inFlight--; lifecycle.notifyAll(); }
          });
    }

    private Reply error(int status, String code) { return jsonReply(status, Map.of("code", code)); }
    private Reply jsonReply(int status, Object value) {
        try { return new Reply(status, json.writeValueAsBytes(value)); }
        catch (com.fasterxml.jackson.core.JsonProcessingException ex) { throw new IllegalStateException(ex); }
    }
    private record Reply(int status, byte[] body) {}

    private Mono<Void> send(HttpServerResponse res, Reply reply) {
        if (reply.status == 503) res.header("Retry-After", "1");
        res.status(reply.status).header(HttpHeaderNames.CONTENT_TYPE, "application/json; charset=utf-8")
                .header(HttpHeaderNames.CACHE_CONTROL, "no-store");
        return res.sendByteArray(Mono.just(reply.body)).then();
    }

    @Override public boolean isRunning() { return accepting; }
    int localPort() { return server.port(); }
    @Override public void stop() {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        synchronized (lifecycle) {
            accepting = false;
            while (inFlight > 0) {
                long left = deadline - System.nanoTime();
                if (left <= 0) break;
                try { TimeUnit.NANOSECONDS.timedWait(lifecycle, left); }
                catch (InterruptedException ex) { Thread.currentThread().interrupt(); break; }
            }
        }
        releaseResources();
    }
    private void releaseResources() {
        try { if (server != null) server.disposeNow(Duration.ofSeconds(5)); }
        finally {
            if (reads != null) reads.dispose();
            if (loops != null) loops.disposeLater().block(Duration.ofSeconds(10));
        }
    }
}

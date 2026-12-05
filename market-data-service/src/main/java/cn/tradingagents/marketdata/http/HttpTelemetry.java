package cn.tradingagents.marketdata.http;

import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.DoubleHistogram;
import io.opentelemetry.api.metrics.LongCounter;
import io.opentelemetry.api.metrics.LongUpDownCounter;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.propagation.TextMapGetter;
import io.opentelemetry.context.propagation.TextMapPropagator;
import java.util.List;
import java.util.Set;
import java.util.function.Function;
import reactor.core.publisher.Mono;
import reactor.core.publisher.SignalType;
import reactor.netty.http.server.HttpServerRequest;
import reactor.netty.http.server.HttpServerResponse;

/** Observe the subscribed exchange through the response write, including cancellation. */
final class HttpTelemetry {
    private static final String SCOPE = "cn.tradingagents.marketdata.http";
    private static final AttributeKey<String> METHOD = AttributeKey.stringKey("http.request.method");
    private static final AttributeKey<String> ROUTE = AttributeKey.stringKey("http.route");
    private static final AttributeKey<Long> STATUS = AttributeKey.longKey("http.response.status_code");
    private static final AttributeKey<String> ERROR = AttributeKey.stringKey("error.type");
    private static final Set<String> METHODS = Set.of("GET","HEAD","POST","PUT","DELETE","CONNECT","OPTIONS","TRACE","PATCH");
    private static final List<String> TRACE_HEADERS = List.of("traceparent", "tracestate");
    private static final TextMapGetter<HttpServerRequest> HEADERS = new TextMapGetter<>() {
        public Iterable<String> keys(HttpServerRequest carrier) { return TRACE_HEADERS; }
        public String get(HttpServerRequest carrier, String key) {
            return TRACE_HEADERS.contains(key) ? carrier.requestHeaders().get(key) : null;
        }
    };

    private final TextMapPropagator propagator;
    private final Tracer tracer;
    private final DoubleHistogram duration;
    private final LongCounter requests;
    private final LongUpDownCounter active;

    HttpTelemetry(OpenTelemetry telemetry) {
        propagator = telemetry.getPropagators().getTextMapPropagator();
        tracer = telemetry.getTracer(SCOPE);
        var meter = telemetry.getMeter(SCOPE);
        duration = meter.histogramBuilder("http.server.request.duration").setUnit("s")
                .setExplicitBucketBoundariesAdvice(List.of(.005,.01,.025,.05,.075,.1,.25,.5,.75,1.,2.5,5.,7.5,10.))
                .build();
        requests = meter.counterBuilder("market.http.server.requests").setUnit("{request}").build();
        active = meter.upDownCounterBuilder("http.server.active_requests").setUnit("{request}").build();
    }

    Mono<Void> observe(HttpServerRequest req, HttpServerResponse res, String route, Function<Exchange,Mono<Void>> action) {
        return Mono.defer(() -> {
            String method = METHODS.contains(req.method().name()) ? req.method().name() : "_OTHER";
            var attrs = Attributes.builder().put(METHOD, method);
            if (route != null) attrs.put(ROUTE, route);
            var tags = attrs.build();
            Context parent = propagator.extract(Context.root(), req, HEADERS);
            Span span = tracer.spanBuilder(route == null ? method : method + " " + route)
                    .setSpanKind(SpanKind.SERVER).setParent(parent).setAllAttributes(tags).startSpan();
            var exchange = new Exchange(parent.with(span));
            long start = System.nanoTime();
            active.add(1, tags, exchange.context);
            return Mono.defer(() -> action.apply(exchange)).doOnError(exchange::error)
                    .doFinally(signal -> {
                        var end = tags.toBuilder();
                        int status = res.hasSentHeaders() ? res.status().code() : 0;
                        if (status != 0) end.put(STATUS, (long)status);
                        String error = exchange.error;
                        // Reactor Netty can cancel the handler subscription when it releases
                        // a completed single-response exchange. A peer abort before response
                        // commitment has no status; outbound write failures use doOnError.
                        if (error == null && signal == SignalType.CANCEL && status == 0) error = "cancelled";
                        if (error == null && status >= 500) error = Integer.toString(status);
                        if (error != null) {
                            end.put(ERROR, error);
                            span.setStatus(StatusCode.ERROR);
                        }
                        Attributes result = end.build();
                        duration.record((System.nanoTime() - start) / 1e9, result, exchange.context);
                        requests.add(1, result, exchange.context);
                        active.add(-1, tags, exchange.context);
                        span.setAllAttributes(result);
                        span.end();
                    });
        });
    }

    static final class Exchange {
        final Context context;
        private volatile String error;
        Exchange(Context context) { this.context = context; }
        void noteTimeout(Throwable failure) {
            for (Throwable ex = failure; ex != null; ex = ex.getCause()) {
                if (ex instanceof java.util.concurrent.TimeoutException || ex instanceof java.net.SocketTimeoutException
                        || ex instanceof java.sql.SQLTimeoutException || ex instanceof io.netty.handler.timeout.TimeoutException
                        || ex instanceof org.springframework.dao.QueryTimeoutException) {
                    error = "timeout";
                    return;
                }
            }
        }
        private void error(Throwable failure) {
            noteTimeout(failure);
            if (error == null) error = failure instanceof java.io.IOException ? "connection_error" : "internal_error";
        }
    }
}

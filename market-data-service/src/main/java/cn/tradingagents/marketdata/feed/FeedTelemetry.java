package cn.tradingagents.marketdata.feed;

import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.DoubleHistogram;
import io.opentelemetry.api.metrics.LongCounter;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.Tracer;

final class FeedTelemetry {
    private static final String SCOPE = "cn.tradingagents.marketdata.feed";
    private static final AttributeKey<String> API = AttributeKey.stringKey("market.api");
    private static final AttributeKey<String> OUTCOME = AttributeKey.stringKey("market.attempt.outcome");
    private final Tracer tracer;
    private final LongCounter attempts;
    private final DoubleHistogram duration;

    FeedTelemetry(OpenTelemetry telemetry) {
        tracer = telemetry.getTracer(SCOPE);
        var meter = telemetry.getMeter(SCOPE);
        attempts = meter.counterBuilder("market.feed.attempts")
                .setDescription("Finished provider collection attempts").build();
        duration = meter.histogramBuilder("market.feed.duration")
                .setDescription("Time from claim to attempt outcome").setUnit("s").build();
    }

    Span start(FeedQueue.Lease lease) {
        var task = lease.task();
        var span = tracer.spanBuilder("market.feed.collect").setNoParent()
                .setAttribute(API, task.api()).setAttribute("market.job.key", task.key())
                .setAttribute("market.attempt.number", (long) lease.attempts()).startSpan();
        span.addEvent("job.claimed");
        return span;
    }

    void finish(Span span, String api, String outcome, long started) {
        span.setAttribute(OUTCOME, outcome);
        if (!"done".equals(outcome)) span.setStatus(StatusCode.ERROR, outcome);
        var attributes = Attributes.of(API, api, OUTCOME, outcome);
        attempts.add(1, attributes);
        duration.record((System.nanoTime() - started) / 1_000_000_000.0, attributes);
        span.end();
    }
}

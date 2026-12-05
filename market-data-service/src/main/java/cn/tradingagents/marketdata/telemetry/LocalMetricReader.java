package cn.tradingagents.marketdata.telemetry;

import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.sdk.common.CompletableResultCode;
import io.opentelemetry.sdk.metrics.InstrumentType;
import io.opentelemetry.sdk.metrics.data.AggregationTemporality;
import io.opentelemetry.sdk.metrics.data.DoublePointData;
import io.opentelemetry.sdk.metrics.data.LongPointData;
import io.opentelemetry.sdk.metrics.data.MetricData;
import io.opentelemetry.sdk.metrics.export.CollectionRegistration;
import io.opentelemetry.sdk.metrics.export.MetricReader;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.function.Predicate;
import org.springframework.stereotype.Component;

/** An on-demand cumulative SDK reader for the local console, independent of OTLP export. */
@Component
public final class LocalMetricReader implements MetricReader {
    private volatile CollectionRegistration registration;
    private static final AttributeKey<Long> STATUS = AttributeKey.longKey("http.response.status_code");
    private static final AttributeKey<String> MEMORY_TYPE = AttributeKey.stringKey("jvm.memory.type");
    private static final AttributeKey<String> OUTCOME = AttributeKey.stringKey("market.request.outcome");

    @Override public void register(CollectionRegistration registration) { this.registration = registration; }
    @Override public AggregationTemporality getAggregationTemporality(InstrumentType type) {
        return AggregationTemporality.CUMULATIVE;
    }
    @Override public CompletableResultCode forceFlush() { return CompletableResultCode.ofSuccess(); }
    @Override public CompletableResultCode shutdown() {
        registration = null;
        return CompletableResultCode.ofSuccess();
    }

    public record Jvm(Double uptimeSeconds, Double heapUsedBytes, Double heapMaxBytes, Double threads,
                      Double processCpuRatio, Double gcSeconds) {}
    public record Http(long requests, long clientErrors, long serverErrors, long active, Double meanDurationMs) {}
    public record Tushare(long requests, long errors, Double meanDurationMs) {}
    public record Snapshot(String service, String observedAt, Jvm jvm, Http http, Tushare tushare) {}

    public Snapshot snapshot() {
        var reader = registration;
        if (reader == null) throw new TelemetryUnavailable();
        var data = new HashMap<String, MetricData>();
        String service = "market-data-service";
        for (var metric : reader.collectAllMetrics()) {
            data.put(metric.getName(), metric);
            var name = metric.getResource().getAttribute(AttributeKey.stringKey("service.name"));
            if (name != null) service = name;
        }
        Predicate<Attributes> heap = a -> "heap".equals(a.get(MEMORY_TYPE));
        var jvm = new Jvm(value(data, "process.uptime"), value(data.get("jvm.memory.used"), heap),
                value(data.get("jvm.memory.limit"), heap), value(data, "jvm.thread.count"),
                value(data, "jvm.cpu.recent_utilization"), value(data, "market.jvm.gc.collection.time"));
        var requests = data.get("market.http.server.requests");
        var duration = distribution(data.get("http.server.request.duration"));
        var http = new Http(count(requests, a -> true), count(requests, a -> statusClass(a) == 4),
                count(requests, a -> statusClass(a) == 5), count(data.get("http.server.active_requests"), a -> true),
                duration.meanMs());
        var upstream = distribution(data.get("market.tushare.request.duration"));
        return new Snapshot(service, Instant.now().toString(), jvm, http,
                new Tushare(upstream.count, upstream.errors, upstream.meanMs()));
    }

    private static long statusClass(Attributes attributes) {
        Long status = attributes.get(STATUS);
        return status == null ? 0 : status / 100;
    }
    private static long count(MetricData metric, Predicate<Attributes> include) {
        return metric == null ? 0 : metric.getLongSumData().getPoints().stream()
                .filter(p -> include.test(p.getAttributes())).mapToLong(LongPointData::getValue).sum();
    }
    private static Double value(Map<String, MetricData> data, String name) {
        return value(data.get(name), a -> true);
    }
    private static Double value(MetricData metric, Predicate<Attributes> include) {
        if (metric == null) return null;
        double sum = 0;
        boolean found = false;
        for (var point : metric.getData().getPoints()) {
            if (!include.test(point.getAttributes())) continue;
            if (point instanceof LongPointData number) sum += number.getValue();
            else if (point instanceof DoublePointData number) sum += number.getValue();
            else continue;
            found = true;
        }
        return found ? sum : null;
    }
    private record Distribution(long count, double seconds, long errors) {
        Double meanMs() { return count == 0 ? null : 1000.0 * seconds / count; }
    }
    private static Distribution distribution(MetricData metric) {
        long count = 0, errors = 0;
        double seconds = 0;
        if (metric != null) {
            for (var point : metric.getHistogramData().getPoints()) {
                count += point.getCount();
                seconds += point.getSum();
                String outcome = point.getAttributes().get(OUTCOME);
                if (outcome != null && !outcome.equals("ok")) errors += point.getCount();
            }
        }
        return new Distribution(count, seconds, errors);
    }
}

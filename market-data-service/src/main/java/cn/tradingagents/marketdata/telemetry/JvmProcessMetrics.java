package cn.tradingagents.marketdata.telemetry;

import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.BatchCallback;
import io.opentelemetry.api.metrics.ObservableLongMeasurement;
import jakarta.annotation.PreDestroy;
import java.lang.management.ManagementFactory;
import java.lang.management.MemoryUsage;
import java.time.Duration;
import java.time.Instant;
import org.springframework.stereotype.Component;

/** Reads the local service process at the time of each SDK metric collection. */
@Component
public final class JvmProcessMetrics implements AutoCloseable {
    private static final AttributeKey<String> MEMORY_TYPE = AttributeKey.stringKey("jvm.memory.type");
    private static final AttributeKey<String> GC_NAME = AttributeKey.stringKey("jvm.gc.name");
    private final BatchCallback callback;

    public JvmProcessMetrics(OpenTelemetry telemetry) {
        var meter = telemetry.getMeter("cn.tradingagents.marketdata.jvm");
        var used = meter.upDownCounterBuilder("jvm.memory.used").setUnit("By")
                .setDescription("Bytes currently used, aggregated by JVM memory type").buildObserver();
        var committed = meter.upDownCounterBuilder("jvm.memory.committed").setUnit("By")
                .setDescription("Bytes currently committed by the JVM").buildObserver();
        var limit = meter.upDownCounterBuilder("jvm.memory.limit").setUnit("By")
                .setDescription("Maximum obtainable bytes, when defined by the JVM").buildObserver();
        var threads = meter.upDownCounterBuilder("jvm.thread.count").setUnit("{thread}")
                .setDescription("Current number of live JVM platform threads").buildObserver();
        var cpuTime = meter.counterBuilder("jvm.cpu.time").ofDoubles().setUnit("s")
                .setDescription("Total CPU time consumed by this JVM process").buildObserver();
        var cpuLoad = meter.gaugeBuilder("jvm.cpu.recent_utilization").setUnit("1")
                .setDescription("Recent process CPU utilization reported by the JVM").buildObserver();
        var uptime = meter.gaugeBuilder("process.uptime").setUnit("s")
                .setDescription("Elapsed seconds since this operating system process started").buildObserver();
        var gcCount = meter.counterBuilder("market.jvm.gc.collections").setUnit("{collection}")
                .setDescription("Cumulative collection count reported by each collector").buildObserver();
        var gcTime = meter.counterBuilder("market.jvm.gc.collection.time").ofDoubles().setUnit("s")
                .setDescription("Cumulative collection time reported by each collector").buildObserver();

        var memory = ManagementFactory.getMemoryMXBean();
        var threadBean = ManagementFactory.getThreadMXBean();
        var os = ManagementFactory.getOperatingSystemMXBean();
        var collectors = ManagementFactory.getGarbageCollectorMXBeans();
        var processStart = ProcessHandle.current().info().startInstant();
        callback = meter.batchCallback(() -> {
            recordMemory("heap", memory.getHeapMemoryUsage(), used, committed, limit);
            recordMemory("non_heap", memory.getNonHeapMemoryUsage(), used, committed, limit);
            threads.record(threadBean.getThreadCount());
            processStart.ifPresent(start -> uptime.record(Duration.between(start, Instant.now()).toMillis() / 1000.0));
            if (os instanceof com.sun.management.OperatingSystemMXBean process) {
                long nanos = process.getProcessCpuTime();
                if (nanos >= 0) cpuTime.record(nanos / 1_000_000_000.0);
                double load = process.getProcessCpuLoad();
                if (load >= 0 && load <= 1) cpuLoad.record(load);
            }
            for (var collector : collectors) {
                var attributes = Attributes.of(GC_NAME, collector.getName());
                long count = collector.getCollectionCount();
                long millis = collector.getCollectionTime();
                if (count >= 0) gcCount.record(count, attributes);
                if (millis >= 0) gcTime.record(millis / 1000.0, attributes);
            }
        }, used, committed, limit, threads, cpuTime, cpuLoad, uptime, gcCount, gcTime);
    }

    private static void recordMemory(String type, MemoryUsage usage, ObservableLongMeasurement used,
                                     ObservableLongMeasurement committed, ObservableLongMeasurement limit) {
        var attributes = Attributes.of(MEMORY_TYPE, type);
        used.record(usage.getUsed(), attributes);
        committed.record(usage.getCommitted(), attributes);
        if (usage.getMax() >= 0) limit.record(usage.getMax(), attributes);
    }

    @Override @PreDestroy
    public void close() {
        callback.close();
    }
}

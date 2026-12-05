package cn.tradingagents.marketdata.telemetry;

import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.metrics.SdkMeterProvider;
import java.time.Instant;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class JvmProcessMetricsTest {
    @Test void consoleReadsLiveJvmValuesWithoutAnExternalCollector() {
        var reader = new LocalMetricReader();
        var provider = SdkMeterProvider.builder().registerMetricReader(reader).build();
        try (var sdk = OpenTelemetrySdk.builder().setMeterProvider(provider).build();
             var instruments = new JvmProcessMetrics(sdk)) {
            var before = Instant.now();
            var snapshot = reader.snapshot();
            var jvm = snapshot.jvm();
            assertFalse(Instant.parse(snapshot.observedAt()).isBefore(before));
            assertTrue(jvm.threads() > 0);
            assertTrue(jvm.heapUsedBytes() > 0);
            if (jvm.heapMaxBytes() != null) assertTrue(jvm.heapMaxBytes() >= jvm.heapUsedBytes());
            if (ProcessHandle.current().info().startInstant().isPresent()) assertTrue(jvm.uptimeSeconds() >= 0);
            if (jvm.processCpuRatio() != null) assertTrue(jvm.processCpuRatio() >= 0 && jvm.processCpuRatio() <= 1);
            if (jvm.gcSeconds() != null) assertTrue(jvm.gcSeconds() >= 0);
        }
    }
}

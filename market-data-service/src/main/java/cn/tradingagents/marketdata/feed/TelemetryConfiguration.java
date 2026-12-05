package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.telemetry.LocalMetricReader;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.autoconfigure.AutoConfiguredOpenTelemetrySdk;
import io.opentelemetry.sdk.trace.samplers.Sampler;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
class TelemetryConfiguration {
    @Bean(destroyMethod = "close")
    OpenTelemetrySdk marketTelemetry(LocalMetricReader localMetrics) {
        return AutoConfiguredOpenTelemetrySdk.builder()
                .disableShutdownHook()
                .addMeterProviderCustomizer((provider, config) -> provider.registerMetricReader(localMetrics))
                .addPropertiesSupplier(() -> Map.of("otel.service.name", "market-data-service",
                        "otel.exporter.otlp.protocol", "http/protobuf", "otel.logs.exporter", "none"))
                .addPropertiesCustomizer(config -> {
                    var defaults = new HashMap<String, String>();
                    for (String signal : List.of("traces", "metrics")) {
                        String exporter = "otel." + signal + ".exporter";
                        if (config.getString(exporter) == null) {
                            boolean configured = config.getString("otel.exporter.otlp.endpoint") != null
                                    || config.getString("otel.exporter.otlp." + signal + ".endpoint") != null;
                            defaults.put(exporter, configured ? "otlp" : "none");
                        }
                    }
                    return defaults;
                })
                .addSamplerCustomizer((sampler, config) -> "none".equals(config.getString("otel.traces.exporter"))
                        ? Sampler.alwaysOff() : sampler)
                .build().getOpenTelemetrySdk();
    }
}

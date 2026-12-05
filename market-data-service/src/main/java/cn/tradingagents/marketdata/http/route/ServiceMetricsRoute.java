package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.telemetry.LocalMetricReader;
import java.util.Map;

@MarketHttpComponent
final class ServiceMetricsRoute extends MarketRoute {
    private final LocalMetricReader metrics;

    ServiceMetricsRoute(LocalMetricReader metrics) {
        super(Method.GET, "/v1/market/service-metrics");
        this.metrics = metrics;
    }

    @Override public Object handle(Map<String, String> parameters) {
        if (!parameters.isEmpty()) throw new IllegalArgumentException("No parameters supported");
        return metrics.snapshot();
    }
}

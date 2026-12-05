package cn.tradingagents.marketdata.http.route;

import java.util.Map;

public abstract class MarketRoute {
    public enum Method { GET, POST }
    public record Endpoint(Method method, String path) {}

    private final Endpoint endpoint;

    protected MarketRoute(Method method, String path) {
        this.endpoint = new Endpoint(method, path);
    }

    public final Endpoint endpoint() {
        return endpoint;
    }

    public abstract Object handle(Map<String, String> parameters);
}

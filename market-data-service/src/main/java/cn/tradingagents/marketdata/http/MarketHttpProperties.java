package cn.tradingagents.marketdata.http;

public final class MarketHttpProperties {
    private static final String PREFIX = "market.http.";

    public static final String ENABLED = PREFIX + "enabled";
    public static final String HOST = PREFIX + "host";
    public static final String PORT = PREFIX + "port";
    public static final String TOKEN = PREFIX + "token";
    public static final String WORKERS = PREFIX + "workers";
    public static final String QUEUE_SIZE = PREFIX + "queue-size";
    public static final String MAX_RESPONSE_BYTES = PREFIX + "max-response-bytes";

    private MarketHttpProperties() {}
}

package cn.tradingagents.marketdata.telemetry;

public final class TelemetryUnavailable extends IllegalStateException {
    public TelemetryUnavailable() {
        super("OpenTelemetry metric collection is unavailable");
    }
}

package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.MinuteReceiptMonitor;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.MinuteReceiptQuery;
import java.util.Map;

@MarketHttpComponent
final class MinuteReceiptsRoute extends MarketRoute {
    private final MinuteReceiptMonitor monitor;

    MinuteReceiptsRoute(MinuteReceiptMonitor monitor) {
        super(Method.GET, "/v1/market/minute-receipts");
        this.monitor = monitor;
    }

    @Override public Object handle(Map<String, String> parameters) {
        return monitor.read(MinuteReceiptQuery.from(parameters));
    }
}

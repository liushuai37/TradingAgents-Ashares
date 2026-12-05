package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.DailyCollectionMonitor;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.DailyCollectionQuery;
import java.util.Map;

@MarketHttpComponent
final class DailyCollectionRoute extends MarketRoute {
    private final DailyCollectionMonitor monitor;

    DailyCollectionRoute(DailyCollectionMonitor monitor) {
        super(Method.GET, "/v1/market/daily-collection");
        this.monitor = monitor;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        return monitor.read(DailyCollectionQuery.from(parameters).tradeDate());
    }
}

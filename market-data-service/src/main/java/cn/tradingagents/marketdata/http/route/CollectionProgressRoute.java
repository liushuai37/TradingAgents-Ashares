package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.CollectionMonitorData;
import cn.tradingagents.marketdata.feed.DailyCollectionMonitor;
import cn.tradingagents.marketdata.feed.MinuteCollectionMonitor;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.CollectionProgressQuery;
import java.util.Map;

@MarketHttpComponent
final class CollectionProgressRoute extends MarketRoute {
    private final DailyCollectionMonitor daily;
    private final MinuteCollectionMonitor minute;

    CollectionProgressRoute(DailyCollectionMonitor daily, MinuteCollectionMonitor minute) {
        super(Method.GET, "/v1/market/collection-progress");
        this.daily = daily;
        this.minute = minute;
    }

    @Override
    public CollectionMonitorData.Group handle(Map<String, String> parameters) {
        var query = CollectionProgressQuery.from(parameters);
        if ("minute".equals(query.dataset())) {
            return minute.readGroup(query.tradeDate(), query.symbol(), query.offset(), query.limit(), query.result());
        }
        return daily.readGroup(query.tradeDate(), query.dataset(), query.symbol(), query.offset(), query.limit(), query.result());
    }
}

package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import java.util.Map;

@MarketHttpComponent
final class MinuteRecoveryStatusRoute extends MarketRoute {
    private final FeedScheduler feed;

    MinuteRecoveryStatusRoute(FeedScheduler feed) {
        super(Method.GET, MinuteRecoveryRequest.PATH);
        this.feed = feed;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        var request = MinuteRecoveryRequest.Status.from(parameters);
        return feed.minuteRecovery(request.symbol(), request.tradeDate());
    }
}

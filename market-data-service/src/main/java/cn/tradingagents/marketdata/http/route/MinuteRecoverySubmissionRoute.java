package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import java.util.Map;

@MarketHttpComponent
final class MinuteRecoverySubmissionRoute extends MarketRoute {
    private final FeedScheduler feed;

    MinuteRecoverySubmissionRoute(FeedScheduler feed) {
        super(Method.POST, MinuteRecoveryRequest.PATH);
        this.feed = feed;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        var request = MinuteRecoveryRequest.Submission.from(parameters);
        return feed.requestMinuteRecovery(request.symbol(), request.from(), request.to());
    }
}

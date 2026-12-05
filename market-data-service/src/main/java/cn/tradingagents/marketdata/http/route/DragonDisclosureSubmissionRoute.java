package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.DragonDisclosureQuery;
import java.util.Map;

@MarketHttpComponent
final class DragonDisclosureSubmissionRoute extends MarketRoute {
    private final FeedScheduler feed;

    DragonDisclosureSubmissionRoute(FeedScheduler feed) {
        super(Method.POST, DragonDisclosuresRoute.PATH);
        this.feed = feed;
    }

    @Override public Object handle(Map<String,String> parameters) {
        var query = DragonDisclosureQuery.from(parameters, true);
        return feed.requestDragonDisclosures(query.dataset(), query.symbol(), query.tradeDate());
    }
}

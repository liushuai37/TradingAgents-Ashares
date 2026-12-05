package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.DragonDisclosureQuery;
import java.util.Map;

@MarketHttpComponent
final class DragonDisclosuresRoute extends MarketRoute {
    static final String PATH = "/v1/market/dragon-disclosures";
    private final FeedScheduler feed;

    DragonDisclosuresRoute(FeedScheduler feed) {
        super(Method.GET, PATH);
        this.feed = feed;
    }

    @Override public Object handle(Map<String,String> parameters) {
        var query = DragonDisclosureQuery.from(parameters, false);
        return feed.dragonDisclosures(query.dataset(), query.symbol(), query.tradeDate(), query.requestId());
    }
}

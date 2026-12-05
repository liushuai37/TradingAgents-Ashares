package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.MarketCloseQuery;
import java.util.Map;

@MarketHttpComponent
class MarketCloseRoute extends MarketRoute {
    private final FeedScheduler feed;
    private final boolean submit;

    @org.springframework.beans.factory.annotation.Autowired
    MarketCloseRoute(FeedScheduler feed) { this(feed, false); }
    MarketCloseRoute(FeedScheduler feed, boolean submit) {
        super(submit ? Method.POST : Method.GET,"/v1/market/market-close");
        this.feed = feed;
        this.submit = submit;
    }
    @Override public Object handle(Map<String,String> parameters) {
        var q = MarketCloseQuery.from(parameters,submit);
        return feed.marketClose(q.dataset(),q.date(),q.requestId(),submit);
    }
}

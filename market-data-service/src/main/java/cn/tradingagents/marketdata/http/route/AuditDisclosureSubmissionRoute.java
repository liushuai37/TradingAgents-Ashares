package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.AuditDisclosureQuery;
import java.util.Map;

@MarketHttpComponent
final class AuditDisclosureSubmissionRoute extends MarketRoute {
    private final FeedScheduler feed;

    AuditDisclosureSubmissionRoute(FeedScheduler feed) {
        super(Method.POST, AuditDisclosuresRoute.PATH);
        this.feed = feed;
    }

    @Override public Object handle(Map<String,String> parameters) {
        var query = AuditDisclosureQuery.from(parameters, true);
        return feed.requestAuditDisclosures(query.symbol(), query.from(), query.to());
    }
}

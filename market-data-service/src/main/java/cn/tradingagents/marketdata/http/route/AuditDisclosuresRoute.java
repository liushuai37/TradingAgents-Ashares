package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.AuditDisclosureQuery;
import java.util.Map;

@MarketHttpComponent
final class AuditDisclosuresRoute extends MarketRoute {
    static final String PATH = "/v1/market/audit-disclosures";
    private final FeedScheduler feed;

    AuditDisclosuresRoute(FeedScheduler feed) {
        super(Method.GET, PATH);
        this.feed = feed;
    }

    @Override public Object handle(Map<String,String> parameters) {
        var query = AuditDisclosureQuery.from(parameters, false);
        return feed.auditDisclosures(query.symbol(), query.from(), query.to(), query.requestId());
    }
}

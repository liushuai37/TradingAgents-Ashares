package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.CompanyAnnouncementQuery;
import java.util.Map;

@MarketHttpComponent
final class CompanyAnnouncementsRoute extends MarketRoute {
    static final String PATH = "/v1/market/company-announcements";
    private final FeedScheduler feed;

    CompanyAnnouncementsRoute(FeedScheduler feed) {
        super(Method.GET, PATH);
        this.feed = feed;
    }

    @Override public Object handle(Map<String,String> parameters) {
        var query = CompanyAnnouncementQuery.from(parameters, false);
        return feed.companyAnnouncements(query.symbol(), query.from(), query.to(), query.requestId());
    }
}

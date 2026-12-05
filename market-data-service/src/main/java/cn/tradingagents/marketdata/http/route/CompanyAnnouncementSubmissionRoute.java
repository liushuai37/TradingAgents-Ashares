package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.bo.CompanyAnnouncementQuery;
import java.util.Map;

@MarketHttpComponent
final class CompanyAnnouncementSubmissionRoute extends MarketRoute {
    private final FeedScheduler feed;

    CompanyAnnouncementSubmissionRoute(FeedScheduler feed) {
        super(Method.POST, CompanyAnnouncementsRoute.PATH);
        this.feed = feed;
    }

    @Override public Object handle(Map<String,String> parameters) {
        var query = CompanyAnnouncementQuery.from(parameters, true);
        return feed.requestCompanyAnnouncements(query.symbol(), query.from(), query.to());
    }
}

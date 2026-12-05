package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.feed.FeedScheduler;
import cn.tradingagents.marketdata.http.MarketHttpComponent;

@MarketHttpComponent
final class MarketCloseSubmissionRoute extends MarketCloseRoute {
    MarketCloseSubmissionRoute(FeedScheduler feed) { super(feed,true); }
}

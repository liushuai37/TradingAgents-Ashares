package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.MarketQueries;
import cn.tradingagents.marketdata.query.bo.IndexDailyQuery;
import java.util.Map;

@MarketHttpComponent
final class IndexDailyBarsRoute extends MarketRoute {
    private final MarketQueries queries;

    IndexDailyBarsRoute(MarketQueries queries) {
        super(Method.GET, "/v1/market/index-daily-bars");
        this.queries = queries;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        return queries.indexDaily(IndexDailyQuery.from(parameters));
    }
}

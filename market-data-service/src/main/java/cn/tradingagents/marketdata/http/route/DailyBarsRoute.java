package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.MarketQueries;
import cn.tradingagents.marketdata.query.bo.DailyBarsQuery;
import java.util.Map;

@MarketHttpComponent
final class DailyBarsRoute extends MarketRoute {
    private final MarketQueries queries;

    DailyBarsRoute(MarketQueries queries) {
        super(Method.GET, "/v1/market/daily-bars");
        this.queries = queries;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        return queries.daily(DailyBarsQuery.from(parameters));
    }
}

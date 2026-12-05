package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.MarketQueries;
import cn.tradingagents.marketdata.query.bo.MinuteBarsQuery;
import java.util.Map;

@MarketHttpComponent
final class IntradayMinutesRoute extends MarketRoute {
    private final MarketQueries queries;

    IntradayMinutesRoute(MarketQueries queries) {
        super(Method.GET, "/v1/market/intraday-minutes");
        this.queries = queries;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        return queries.minutes(MinuteBarsQuery.from(parameters));
    }
}

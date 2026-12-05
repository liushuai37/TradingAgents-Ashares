package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.CockpitMarketQueries;
import cn.tradingagents.marketdata.query.bo.CockpitQuery;
import java.util.Map;

@MarketHttpComponent
final class CockpitMarketRoute extends MarketRoute {
    private final CockpitMarketQueries queries;

    CockpitMarketRoute(CockpitMarketQueries queries) {
        super(Method.GET, "/v1/market/cockpit-market");
        this.queries = queries;
    }
    @Override public Object handle(Map<String,String> params) { return queries.snapshot(CockpitQuery.from(params)); }
}

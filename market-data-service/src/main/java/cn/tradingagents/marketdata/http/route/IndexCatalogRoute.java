package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.MarketQueries;
import cn.tradingagents.marketdata.query.bo.IndexCatalogQuery;
import java.util.Map;

@MarketHttpComponent
final class IndexCatalogRoute extends MarketRoute {
    private final MarketQueries queries;

    IndexCatalogRoute(MarketQueries queries) {
        super(Method.GET, "/v1/market/indices");
        this.queries = queries;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        return queries.indices(IndexCatalogQuery.from(parameters));
    }
}

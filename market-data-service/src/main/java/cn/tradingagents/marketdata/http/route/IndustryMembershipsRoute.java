package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpComponent;
import cn.tradingagents.marketdata.query.MarketQueries;
import cn.tradingagents.marketdata.query.bo.IndustryMembershipQuery;
import java.util.Map;

@MarketHttpComponent
final class IndustryMembershipsRoute extends MarketRoute {
    private final MarketQueries queries;

    IndustryMembershipsRoute(MarketQueries queries) {
        super(Method.GET, "/v1/market/industry-memberships");
        this.queries = queries;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        return queries.industryMemberships(IndustryMembershipQuery.from(parameters));
    }
}

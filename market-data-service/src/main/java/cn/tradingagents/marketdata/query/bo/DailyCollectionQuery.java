package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;
import java.util.Map;
import java.util.Set;
import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record DailyCollectionQuery(LocalDate tradeDate) {
    private static final String TRADE_DATE = "tradeDate";

    public static DailyCollectionQuery from(Map<String, String> params) {
        if (!params.keySet().equals(Set.of(TRADE_DATE))) throw invalid("Expected only tradeDate.");
        return new DailyCollectionQuery(new QueryParameters(params).date(TRADE_DATE));
    }
}

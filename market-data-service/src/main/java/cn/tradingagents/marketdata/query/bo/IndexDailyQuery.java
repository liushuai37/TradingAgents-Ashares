package cn.tradingagents.marketdata.query.bo;

import java.util.List;
import java.util.Map;

public record IndexDailyQuery(List<String> symbols, DateRange range, IndexKind kind, PageRequest page) {
    public IndexDailyQuery {
        symbols = List.copyOf(symbols);
    }

    public static IndexDailyQuery from(Map<String, String> params) {
        var input = new QueryParameters(params);
        return new IndexDailyQuery(input.indices("symbols"), input.range(),
                IndexKind.parse(input.take("kind")), input.finishPage());
    }
}

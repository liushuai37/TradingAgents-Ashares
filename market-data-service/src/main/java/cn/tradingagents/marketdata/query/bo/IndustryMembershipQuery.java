package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;
import java.util.List;
import java.util.Map;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record IndustryMembershipQuery(List<String> symbols, LocalDate asOf, String indexCode, PageRequest page) {
    public IndustryMembershipQuery {
        symbols = List.copyOf(symbols);
    }

    public static IndustryMembershipQuery from(Map<String, String> params) {
        var input = new QueryParameters(params);
        var symbols = input.stocks(false);
        var asOf = input.date("asOf");
        var indices = input.indices("indexCode");
        if (indices.size() > 1) throw invalid("Expected one indexCode.");
        return new IndustryMembershipQuery(symbols, asOf, indices.isEmpty() ? null : indices.get(0), input.finishPage());
    }
}

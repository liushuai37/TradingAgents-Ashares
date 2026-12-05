package cn.tradingagents.marketdata.query.bo;

import java.util.List;
import java.util.Map;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record DailyBarsQuery(List<String> symbols, DateRange range, SourceTable part, PageRequest page) {
    private static final String BARS = "bars";
    private static final String SOURCE_TABLES = "source-tables-v1";

    public DailyBarsQuery {
        symbols = List.copyOf(symbols);
    }

    public String projection() { return part == null ? BARS : SOURCE_TABLES; }

    public static DailyBarsQuery from(Map<String, String> params) {
        var input = new QueryParameters(params);
        var symbols = input.stocks(true);
        var range = input.range();
        String projection = input.take("projection");
        String part = input.take("part");
        boolean hasPart = part != null && !part.isEmpty();
        if (projection == null || BARS.equals(projection)) {
            if (!hasPart) return new DailyBarsQuery(symbols, range, null, input.finishPage());
        } else if (SOURCE_TABLES.equals(projection) && symbols.size() == 1 && hasPart) {
            return new DailyBarsQuery(symbols, range, SourceTable.parse(part), input.finishPage());
        }
        throw invalid("Invalid projection or part; source export requires one symbol and one part.");
    }
}

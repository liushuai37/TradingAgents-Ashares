package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record CollectionProgressQuery(LocalDate tradeDate, String dataset, String symbol, int offset, int limit,
                                      String result) {
    private static final String TRADE_DATE = "tradeDate";
    private static final String DATASET = "dataset";
    private static final String SYMBOL = "symbol";
    private static final String OFFSET = "offset";
    private static final String LIMIT = "limit";
    private static final String RESULT = "result";
    private static final Set<String> FIELDS = Set.of(TRADE_DATE, DATASET, SYMBOL, OFFSET, LIMIT, RESULT);
    private static final Set<String> GROUPS = Set.of("daily", "adj_factor", "suspend_d", "minute");

    public static CollectionProgressQuery from(Map<String, String> params) {
        if (!FIELDS.containsAll(params.keySet())) throw invalid("Unsupported collection-progress parameter.");
        var date = new QueryParameters(params).date(TRADE_DATE);
        String dataset = params.getOrDefault(DATASET, "");
        if (!GROUPS.contains(dataset)) throw invalid("Unknown collection dataset.");
        String symbol = params.getOrDefault(SYMBOL, "").toUpperCase(Locale.ROOT);
        if (!symbol.isEmpty() && !symbol.matches("[0-9]{1,6}|[0-9]{6}\\.(SH|SZ|BJ)")) {
            throw invalid("Expected a stock code or a numeric prefix.");
        }
        String result = params.getOrDefault(RESULT, "all");
        if (!Set.of("all", "success", "failed", "unfinished").contains(result)) throw invalid("Unknown result filter.");
        return new CollectionProgressQuery(date, dataset, symbol,
                boundedInt(params.getOrDefault(OFFSET, "0"), OFFSET, Integer.MAX_VALUE),
                boundedInt(params.getOrDefault(LIMIT, "20"), LIMIT, 50), result);
    }

    private static int boundedInt(String raw, String name, int maximum) {
        try {
            int value = Integer.parseInt(raw);
            if (value >= 0 && value <= maximum) return value;
        } catch (NumberFormatException ignored) {
            // Use the same response for malformed and out-of-range pagination.
        }
        throw invalid("Invalid " + name + ".");
    }
}

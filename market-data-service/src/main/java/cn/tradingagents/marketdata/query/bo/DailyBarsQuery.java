package cn.tradingagents.marketdata.query.bo;

import java.util.List;
import java.util.Map;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record DailyBarsQuery(List<String> symbols, DateRange range, String projection, SourceTable part,
                             String afterVersion, PageRequest page) {
    private static final String BARS = "bars";
    private static final String OBSERVED_BARS = "observed-bars-v1";
    private static final String SOURCE_TABLES = "source-tables-v1";
    private static final String SOURCE_REVISIONS = "source-revisions-v1";

    public DailyBarsQuery {
        symbols = List.copyOf(symbols);
    }

    public DailyBarsQuery(List<String> symbols, DateRange range, SourceTable part, PageRequest page) {
        this(symbols, range, part == null ? BARS : SOURCE_TABLES, part, null, page);
    }

    public boolean revisions() { return SOURCE_REVISIONS.equals(projection); }
    public boolean observedBars() { return OBSERVED_BARS.equals(projection); }

    public static DailyBarsQuery from(Map<String, String> params) {
        var input = new QueryParameters(params);
        var symbols = input.stocks(true);
        var range = input.range();
        String projection = input.take("projection");
        String part = input.take("part");
        boolean hasPart = part != null && !part.isEmpty();
        if (projection == null || BARS.equals(projection)) {
            if (!hasPart) return new DailyBarsQuery(symbols, range, BARS, null, null, input.finishPage());
        } else if (OBSERVED_BARS.equals(projection) && symbols.size() == 1 && !hasPart) {
            return new DailyBarsQuery(symbols, range, projection, null, null, input.finishPage());
        } else if (SOURCE_TABLES.equals(projection) && symbols.size() == 1 && hasPart) {
            return new DailyBarsQuery(symbols, range, projection, SourceTable.parse(part), null, input.finishPage());
        } else if (SOURCE_REVISIONS.equals(projection) && symbols.size() == 1 && !hasPart) {
            String after = input.take("afterVersion");
            return new DailyBarsQuery(symbols, range, projection, null, after, input.finishPage());
        }
        throw invalid("Invalid projection or part; source export requires one symbol and one part.");
    }
}

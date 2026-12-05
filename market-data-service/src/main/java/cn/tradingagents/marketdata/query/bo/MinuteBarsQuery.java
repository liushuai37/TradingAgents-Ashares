package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;
import java.util.List;
import java.util.Map;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record MinuteBarsQuery(List<String> symbols, LocalDate tradeDate, Mode mode, PageRequest page) {
    public enum Mode {
        SNAPSHOT("snapshot"), CHANGES("changes");

        private final String wireName;
        Mode(String wireName) { this.wireName = wireName; }
        public String wireName() { return wireName; }

        static Mode parse(String value) {
            if (value == null || SNAPSHOT.wireName.equals(value)) return SNAPSHOT;
            if (CHANGES.wireName.equals(value)) return CHANGES;
            throw invalid("Unsupported minute mode.");
        }
    }

    public MinuteBarsQuery {
        symbols = List.copyOf(symbols);
    }

    public static MinuteBarsQuery from(Map<String, String> params) {
        var input = new QueryParameters(params);
        return new MinuteBarsQuery(input.stocks(false), input.date("tradeDate"),
                Mode.parse(input.take("mode")), input.finishPage());
    }
}

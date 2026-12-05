package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.query.QueryException;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.Map;
import java.util.Set;

final class MinuteRecoveryRequest {
    static final String PATH = "/v1/market/intraday-minutes/recovery";
    private static final String SYMBOL = "symbol";
    private static final String TRADE_DATE = "tradeDate";
    private static final String FROM = "from";
    private static final String TO = "to";

    record Status(String symbol, LocalDate tradeDate) {
        private static final Set<String> REQUIRED = Set.of(SYMBOL, TRADE_DATE);

        static Status from(Map<String, String> parameters) {
            require(parameters, REQUIRED);
            return new Status(parameters.get(SYMBOL), date(parameters.get(TRADE_DATE)));
        }
    }

    record Submission(String symbol, LocalDate from, LocalDate to) {
        private static final Set<String> REQUIRED = Set.of(SYMBOL, FROM, TO);

        static Submission from(Map<String, String> parameters) {
            require(parameters, REQUIRED);
            return new Submission(parameters.get(SYMBOL), date(parameters.get(FROM)), date(parameters.get(TO)));
        }
    }

    private static void require(Map<String, String> parameters, Set<String> required) {
        if (!parameters.keySet().equals(required)) {
            throw new QueryException(400, "INVALID_QUERY", "Unexpected or missing query parameter");
        }
    }

    private static LocalDate date(String value) {
        try {
            return LocalDate.parse(value);
        } catch (DateTimeParseException ex) {
            throw new QueryException(400, "INVALID_QUERY", "Expected ISO date");
        }
    }

    private MinuteRecoveryRequest() {}
}

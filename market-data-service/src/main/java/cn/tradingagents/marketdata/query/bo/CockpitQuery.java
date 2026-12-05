package cn.tradingagents.marketdata.query.bo;

import java.time.*;
import java.time.format.DateTimeParseException;
import java.util.Map;
import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record CockpitQuery(LocalDate tradeDate, OffsetDateTime knownAt) {
    public static CockpitQuery from(Map<String,String> params) {
        if (!params.keySet().equals(java.util.Set.of("tradeDate","knownAt"))) throw invalid("Expected tradeDate and knownAt.");
        var input = new QueryParameters(params);
        LocalDate day = input.date("tradeDate");
        try {
            var time = OffsetDateTime.parse(input.take("knownAt"));
            if (time.toInstant().isAfter(Instant.now()) || day.isAfter(time.atZoneSameInstant(ZoneId.of("Asia/Shanghai")).toLocalDate()))
                throw invalid("Trade date or knowledge time is in the future.");
            return new CockpitQuery(day,time);
        } catch(DateTimeParseException ex) { throw invalid("Expected offset timestamp."); }
    }
}

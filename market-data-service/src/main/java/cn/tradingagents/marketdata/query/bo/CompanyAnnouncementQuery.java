package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;
import java.util.Map;
import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record CompanyAnnouncementQuery(String symbol, LocalDate from, LocalDate to, String requestId) {
    public static CompanyAnnouncementQuery from(Map<String,String> parameters, boolean submission) {
        var p = new QueryParameters(parameters);
        String symbol = p.take("symbol");
        if (symbol == null || !symbol.matches("[0-9]{6}[.](SH|SZ|BJ)")) throw invalid("Expected one A-share symbol");
        LocalDate from = p.date("from"), to = p.date("to");
        if (from.isAfter(to) || to.toEpochDay() - from.toEpochDay() >= 31) throw invalid("Expected 1 to 31 calendar days");
        String id = submission ? null : p.take("requestId");
        if (id != null && !id.matches("anns-[0-9]{8}T(?:[01][0-9]|2[0-3])")) throw invalid("Invalid announcement requestId");
        p.finish();
        return new CompanyAnnouncementQuery(symbol, from, to, id);
    }
}

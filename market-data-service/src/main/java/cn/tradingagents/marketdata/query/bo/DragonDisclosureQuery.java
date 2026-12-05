package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;
import java.util.Map;
import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record DragonDisclosureQuery(String dataset, String symbol, LocalDate tradeDate, String requestId) {
    public static DragonDisclosureQuery from(Map<String,String> parameters, boolean submission) {
        var p = new QueryParameters(parameters);
        String symbol = p.take("symbol"), dataset = p.take("dataset");
        if (symbol == null || !symbol.matches("[0-9]{6}[.](SH|SZ|BJ)")) throw invalid("Expected one A-share symbol");
        if (!("top_list".equals(dataset) || "top_inst".equals(dataset))) throw invalid("Invalid disclosure dataset");
        LocalDate day = p.date("tradeDate");
        String id = submission ? null : p.take("requestId");
        if (id != null && !id.matches("dragon-[0-9]{8}T(?:[01][0-9]|2[0-3])")) throw invalid("Invalid disclosure requestId");
        p.finish();
        return new DragonDisclosureQuery(dataset, symbol, day, id);
    }
}

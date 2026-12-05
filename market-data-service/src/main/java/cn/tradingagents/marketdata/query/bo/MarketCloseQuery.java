package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;
import java.util.Map;
import java.util.Set;
import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record MarketCloseQuery(String dataset, LocalDate date, String requestId) {
    public static final Set<String> DATASETS = Set.of("daily","stk_limit","suspend_d");

    public static MarketCloseQuery from(Map<String,String> parameters, boolean submit) {
        var p = new QueryParameters(parameters);
        String dataset = p.take("dataset");
        if (dataset == null || !DATASETS.contains(dataset)) throw invalid("Unknown closing dataset");
        var date = p.date("date");
        String id = p.take(submit ? "retryOf" : "requestId");
        if (id != null && !id.matches("close-[0-9]{8}T(?:[01][0-9]|2[0-3])(?:-r[0-9]{2})?")) throw invalid("Invalid close requestId");
        p.finish();
        return new MarketCloseQuery(dataset,date,id);
    }
}

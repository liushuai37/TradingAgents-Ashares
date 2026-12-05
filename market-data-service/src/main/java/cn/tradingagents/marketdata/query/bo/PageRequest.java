package cn.tradingagents.marketdata.query.bo;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record PageRequest(String cursor, String dataVersion, int pageSize) {
    public PageRequest {
        if (pageSize < 1 || pageSize > 1000) throw invalid("pageSize must be 1 to 1000.");
    }
}

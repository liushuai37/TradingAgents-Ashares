package cn.tradingagents.marketdata.query.bo;

import java.util.List;
import java.util.Locale;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public enum SourceTable {
    DAILY("ts_code", "trade_date", "open", "high", "low", "close", "vol"),
    ADJ_FACTOR("ts_code", "trade_date", "adj_factor"),
    TRADE_CAL("exchange", "cal_date", "is_open"),
    SUSPEND_D("ts_code", "trade_date", "suspend_timing", "suspend_type");

    private final List<String> fields;

    SourceTable(String... fields) {
        this.fields = List.of(fields);
    }

    public String wireName() { return name().toLowerCase(Locale.ROOT); }
    public List<String> fields() { return fields; }

    static SourceTable parse(String value) {
        for (var table : values()) if (table.wireName().equals(value)) return table;
        throw invalid("Unsupported source projection part.");
    }
}

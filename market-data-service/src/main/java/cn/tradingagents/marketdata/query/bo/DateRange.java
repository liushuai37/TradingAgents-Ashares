package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record DateRange(LocalDate from, LocalDate to) {
    public DateRange {
        if (from.isAfter(to)) throw invalid("from must be on or before to.");
    }
}

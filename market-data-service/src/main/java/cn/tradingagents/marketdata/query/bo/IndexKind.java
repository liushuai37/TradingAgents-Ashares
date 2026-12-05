package cn.tradingagents.marketdata.query.bo;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

public enum IndexKind {
    BROAD("broad"), SW_L1("sw_l1");

    private final String wireName;
    IndexKind(String wireName) { this.wireName = wireName; }
    public String wireName() { return wireName; }

    static IndexKind parse(String value) {
        if (value == null) return null;
        for (var kind : values()) if (kind.wireName.equals(value)) return kind;
        throw invalid("Invalid index kind.");
    }
}

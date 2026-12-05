package cn.tradingagents.marketdata.query;

import java.util.Map;

public final class QueryException extends RuntimeException {
    private final int status;
    private final String code;
    private final Map<String, Object> details;

    public QueryException(int status, String code, String message) {
        this(status, code, message, Map.of());
    }

    public QueryException(int status, String code, String message, Map<String, Object> details) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = Map.copyOf(details);
    }

    public int getStatus() { return status; }
    public String getCode() { return code; }
    public Map<String, Object> getDetails() { return details; }

    public static QueryException invalid(String message) {
        return new QueryException(400, "INVALID_QUERY", message);
    }

    static QueryException mismatch() {
        return new QueryException(400, "CURSOR_SCOPE_MISMATCH", "Cursor does not match this request.");
    }
}

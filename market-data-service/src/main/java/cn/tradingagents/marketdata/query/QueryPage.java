package cn.tradingagents.marketdata.query;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;

final class QueryPage {
    record Row(Map<String, Object> values, List<String> key) {}
    final Map<String, Object> result = new LinkedHashMap<>();
    final MapSqlParameterSource bind = new MapSqlParameterSource();
    final QueryCursor codec;
    final QueryCursor.State cursor;
    final String epoch;
    final String scope;
    final long upper;
    final int size;

    QueryPage(QueryCursor codec, QueryCursor.State cursor, String scope, String epoch, long upper, int size) {
        this.codec = codec;
        this.cursor = cursor;
        this.scope = scope;
        this.epoch = epoch;
        this.upper = upper;
        this.size = size;
        bind.addValue("w", upper).addValue("take", size + 1);
        result.put("dataVersion", epoch + ":" + upper);
        result.put("unitMappingVersion", "tushare-a-share-v1");
    }

    List<String> keys(int arity) {
        if (cursor == null || cursor.mode() == QueryCursor.Mode.RESUME) return List.of();
        if (cursor.keys().size() != arity) throw QueryException.mismatch();
        return cursor.keys();
    }

    void finish(List<Row> fetched, QueryCursor.Mode mode, boolean minutes) {
        boolean more = fetched.size() > size;
        List<Object> values = new ArrayList<>(Math.min(size, fetched.size()));
        for (Row row : fetched.subList(0, Math.min(size, fetched.size()))) values.add(row.values());
        result.put("rows", values);
        result.put("nextCursor", more ? token(mode, fetched.get(size - 1).key()) : null);
        if (minutes) result.put("resumeCursor", more ? null : token(QueryCursor.Mode.RESUME, List.of()));
    }

    private String token(QueryCursor.Mode mode, List<String> keys) {
        return codec.encode(new QueryCursor.State(epoch, upper, scope, mode, keys));
    }

    static String observed(String timestamp) {
        if (timestamp == null) throw new QueryException(503, "PUBLICATION_PENDING",
                "The committed publication is awaiting its durable visibility timestamp.");
        return timestamp;
    }
}

package cn.tradingagents.marketdata.query;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;

final class MinuteQueries {
    private final NamedParameterJdbcTemplate sql;

    MinuteQueries(NamedParameterJdbcTemplate sql) {
        this.sql = sql;
    }

    void snapshot(QueryPage page, List<String> symbols) {
        String filter = "";
        if (!symbols.isEmpty()) {
            record Route(long stock, short shard) {}
            var routes = sql.query("""
                SELECT i.instrument_id,r.shard_id FROM md.instrument i
                JOIN md.instrument_route r USING(instrument_id) WHERE i.symbol IN (:symbols)
                """, page.bind, (rs,n) -> new Route(rs.getLong(1), rs.getShort(2)));
            if (routes.isEmpty()) {
                page.finish(List.of(), QueryCursor.Mode.PAGE, true);
                return;
            }
            page.bind.addValue("stocks", routes.stream().map(Route::stock).toList());
            page.bind.addValue("shards", routes.stream().map(Route::shard).distinct().toList());
            filter = " AND m.instrument_id IN (:stocks) AND m.shard_id IN (:shards)";
        }
        String after = "";
        var keys = page.keys(2);
        if (!keys.isEmpty()) {
            page.bind.addValue("afterTime", OffsetDateTime.parse(keys.get(0)))
                    .addValue("afterStock", Long.parseLong(keys.get(1)));
            after = " AND (m.minute_end_at,m.instrument_id) > (:afterTime,:afterStock)";
        }
        var rows = sql.query("""
            SELECT s.*,p.visibility_observed_at AS available_at,b.source,b.endpoint FROM (
                SELECT DISTINCT ON (m.minute_end_at,m.instrument_id) m.*,i.symbol
                FROM md.minute_rev m
                JOIN md.instrument i ON i.instrument_id=m.instrument_id
                WHERE m.trade_date=:day AND m.release_id<=:w
            """ + filter + after + """
                ORDER BY m.minute_end_at,m.instrument_id,m.release_id DESC
            ) s JOIN md.publication p ON p.release_id=s.release_id
            JOIN md.source_batch b ON b.batch_id=s.batch_id
            WHERE NOT s.is_retracted ORDER BY s.minute_end_at,s.instrument_id LIMIT :take
            """, page.bind, (rs, n) -> {
                Map<String, Object> row = minute(rs);
                return new QueryPage.Row(row, List.of((String) row.get("minuteEndAt"), rs.getString("instrument_id")));
            });
        page.finish(rows, QueryCursor.Mode.PAGE, true);
    }

    void changes(QueryPage page, List<String> symbols) {
        long afterRelease = page.cursor.upper();
        int afterItem = Integer.MAX_VALUE; // snapshot/resume includes every item of this batch
        var keys = page.keys(2);
        if (!keys.isEmpty()) {
            afterRelease = Long.parseLong(keys.get(0));
            afterItem = Integer.parseInt(keys.get(1));
        }
        page.bind.addValue("afterRelease", afterRelease).addValue("afterItem", afterItem);
        String filter = symbols.isEmpty() ? "" : " AND i.symbol IN (:symbols)";
        var rows = sql.query("""
            WITH page AS MATERIALIZED (
                SELECT c.*,i.symbol FROM md.minute_change c JOIN md.instrument i USING (instrument_id)
                WHERE c.trade_date=:day AND c.release_id<=:w
                  AND (c.release_id,c.item_no) > (:afterRelease,:afterItem)
            """ + filter + """
                ORDER BY c.release_id,c.item_no LIMIT :take)
            SELECT f.*,c.symbol,c.item_no,p.visibility_observed_at AS available_at,b.source,b.endpoint,
                   CASE WHEN f.is_retracted THEN 'retract' WHEN previous.is_retracted=false THEN 'correct'
                        ELSE 'insert' END AS operation
            FROM page c JOIN md.minute_rev f
              USING (shard_id,instrument_id,trade_date,minute_end_at,release_id)
            JOIN md.publication p ON p.release_id=c.release_id
            JOIN md.source_batch b ON b.batch_id=f.batch_id
            LEFT JOIN LATERAL (
                SELECT old.is_retracted FROM md.minute_rev old WHERE old.shard_id=c.shard_id
                  AND old.instrument_id=c.instrument_id AND old.trade_date=c.trade_date AND old.minute_end_at=c.minute_end_at
                  AND old.release_id<c.release_id ORDER BY old.release_id DESC LIMIT 1
            ) previous ON true ORDER BY c.release_id,c.item_no
            """, page.bind, (rs, n) -> {
                Map<String, Object> row = minute(rs);
                row.put("operation", rs.getString("operation"));
                row.put("itemNo", rs.getInt("item_no"));
                return new QueryPage.Row(row, List.of(rs.getString("release_id"), rs.getString("item_no")));
            });
        page.finish(rows, QueryCursor.Mode.CHANGE_PAGE, true);
    }

    private static Map<String, Object> minute(ResultSet rs) throws SQLException {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("symbol", rs.getString("symbol"));
        row.put("tradeDate", rs.getString("trade_date"));
        row.put("minuteEndAt", instant(rs, "minute_end_at"));
        row.put("releaseId", rs.getLong("release_id"));
        row.put("batchId", rs.getLong("batch_id"));
        row.put("source", rs.getString("source"));
        row.put("sourceEndpoint", rs.getString("endpoint"));
        row.put("receivedAt", instant(rs, "received_at"));
        row.put("validatedAt", instant(rs, "validated_at"));
        row.put("availableAt", QueryPage.observed(instant(rs, "available_at")));
        row.put("session", rs.getString("session_code"));
        row.put("bar", rs.getBoolean("is_retracted") ? null : DailyQueries.prices(rs));
        return row;
    }

    static String instant(ResultSet rs, String column) throws SQLException {
        OffsetDateTime time = rs.getObject(column, OffsetDateTime.class);
        return time == null ? null : time.toInstant().toString();
    }
}

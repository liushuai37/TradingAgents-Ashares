package cn.tradingagents.marketdata.query;

import cn.tradingagents.marketdata.query.bo.SourceTable;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;

final class DailyQueries {
    private final NamedParameterJdbcTemplate sql;
    private final ObjectMapper json;

    DailyQueries(NamedParameterJdbcTemplate sql, ObjectMapper json) {
        this.sql = sql;
        this.json = json;
    }

    static String exchange(String symbol) {
        return switch (symbol.substring(symbol.lastIndexOf('.') + 1)) {
            case "SH" -> "SSE";
            case "SZ" -> "SZSE";
            case "BJ" -> "BSE";
            default -> throw QueryException.invalid("Unsupported stock exchange.");
        };
    }

    void sourceRevisions(QueryPage page, String symbol, Long after) {
        List<String> cursor = page.keys(1);
        long lower = cursor.isEmpty() ? (after == null ? -1 : after) : Long.parseLong(cursor.get(0));
        page.bind.addValue("symbol", symbol).addValue("exchange", exchange(symbol)).addValue("lower", lower);
        // Bootstrap from the latest relevant publication. Then page forward through every
        // correction, including retractions and an A -> B -> A change between two polls.
        String order = after == null ? " DESC LIMIT 1" : " ASC LIMIT :take";
        var rows = sql.query("""
            SELECT changes.release_id, p.visibility_observed_at FROM (
                SELECT DISTINCT release_id FROM md.source_projection
                WHERE ((endpoint IN ('daily','adj_factor','suspend_d') AND symbol=:symbol)
                       OR (endpoint='trade_cal' AND symbol=:exchange))
                  AND trade_date BETWEEN :start AND :end AND release_id>:lower AND release_id<=:w
                ORDER BY release_id
            """ + order + """
            ) changes JOIN md.publication p USING(release_id) ORDER BY changes.release_id
            """, page.bind, (rs, index) -> {
                String id = rs.getString("release_id");
                var visibility = rs.getTimestamp("visibility_observed_at");
                return new QueryPage.Row(Map.of("dataVersion", page.epoch + ":" + id,
                        "publishedAt", QueryPage.observed(visibility == null ? null : visibility.toInstant().toString())),
                        List.of(id));
            });
        page.finish(rows, QueryCursor.Mode.PAGE, false);
    }

    void projection(QueryPage page, String symbol, SourceTable table) {
        String part = table.wireName();
        List<String> fields = table.fields();
        String series = table == SourceTable.TRADE_CAL ? exchange(symbol) : symbol;
        page.bind.addValue("series", series).addValue("part", part).addValue("symbol", symbol);
        List<String> keys = page.keys(2);
        String after = "";
        if (!keys.isEmpty()) {
            page.bind.addValue("day", LocalDate.parse(keys.get(0))).addValue("key", keys.get(1));
            after = " AND (trade_date,row_key COLLATE \"C\") > (:day,:key)";
        }
        var rows = sql.query("""
            SELECT * FROM (
                SELECT DISTINCT ON (trade_date,row_key COLLATE "C")
                       trade_date,row_key,payload::text,source,is_retracted
                FROM md.source_projection
                WHERE endpoint=:part AND symbol=:series AND trade_date BETWEEN :start AND :end
                  AND release_id<=:w
            """ + after + """
                ORDER BY trade_date,row_key COLLATE "C",release_id DESC
            ) AS latest
            WHERE NOT is_retracted ORDER BY trade_date,row_key COLLATE "C" LIMIT :take
            """, page.bind, (rs, i) -> {
                Map<String, Object> content = parse(rs.getString("payload"));
                Map<String, Object> projected = new LinkedHashMap<>();
                for (String field : fields) {
                    projected.put(field, content.get(field));
                }
                return new QueryPage.Row(projected, List.of(rs.getString("trade_date"), rs.getString("row_key")));
            });

        // Even an empty suspend_d part belongs to its source snapshot. Prefer the requested
        // security's own sources and never borrow an unrelated security's source label.
        var sources = sql.queryForList("""
            SELECT DISTINCT source FROM (
                SELECT DISTINCT ON (trade_date,row_key) source,is_retracted
                FROM md.source_projection WHERE endpoint=:part AND symbol=:series
                  AND trade_date BETWEEN :start AND :end AND release_id<=:w
                ORDER BY trade_date,row_key,release_id DESC
            ) s WHERE NOT is_retracted ORDER BY source
            """, page.bind, String.class);
        if (sources.isEmpty()) sources = sql.queryForList("""
            SELECT DISTINCT source FROM (
                SELECT DISTINCT ON (endpoint,symbol,trade_date,row_key) source,is_retracted
                FROM md.source_projection
                WHERE symbol=:symbol AND trade_date BETWEEN :start AND :end AND release_id<=:w
                ORDER BY endpoint,symbol,trade_date,row_key,release_id DESC
            ) s WHERE NOT is_retracted ORDER BY source
            """, page.bind, String.class);
        page.result.put("source", sources.size() == 1 ? sources.get(0) : null);
        page.result.put("sources", sources);
        page.result.put("part", part);
        page.result.put("fields", fields);
        page.finish(rows, QueryCursor.Mode.PAGE, false);
    }

    private Map<String, Object> parse(String payload) {
        try {
            return json.readValue(payload, new TypeReference<Map<String, Object>>() {});
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Stored source projection is invalid", e);
        }
    }

    private static final String COVERAGE = """
        WITH coverage AS (
            SELECT DISTINCT ON (c.trade_date,i.instrument_id)
                   c.trade_date,c.symbol,c.status,c.conflict,c.release_id AS coverage_version,
                   i.instrument_id,r.shard_id,
                   CASE right(c.symbol,2) WHEN 'SH' THEN 'SSE' WHEN 'SZ' THEN 'SZSE' ELSE 'BSE' END AS exchange
            FROM md.coverage_rev c
            JOIN md.instrument i ON i.symbol=c.symbol
            JOIN md.instrument_route r ON r.instrument_id=i.instrument_id
            WHERE c.symbol IN (:symbols) AND c.trade_date BETWEEN :start AND :end AND c.release_id<=:w
            ORDER BY c.trade_date,i.instrument_id,c.release_id DESC
        ), visible AS (
            SELECT c.*,a.status AS archive_status
            FROM coverage c
            JOIN LATERAL (
                SELECT status FROM md.archive_day_rev
                WHERE exchange=c.exchange AND trade_date=c.trade_date AND release_id<=:w
                ORDER BY release_id DESC LIMIT 1
            ) a ON true
            WHERE c.status IN ('quoted','pending_daily','suspended') AND a.status IN ('archived','pending_daily')
        )
        """;

    void coverage(QueryPage page, List<String> symbols) {
        page.bind.addValue("requestedSymbols", String.join(",", symbols));
        var summary = sql.queryForList(COVERAGE + """
            , universe AS (
                SELECT symbol,
                       CASE right(symbol,2) WHEN 'SH' THEN 'SSE' WHEN 'SZ' THEN 'SZSE' ELSE 'BSE' END AS exchange,
                       greatest(:start,listing.list_date) AS since,least(:end,listing.delist_date) AS until
                FROM unnest(string_to_array(:requestedSymbols,',')) AS q(symbol)
                LEFT JOIN md.instrument i USING(symbol)
                LEFT JOIN LATERAL (
                    SELECT list_date,delist_date FROM (
                        SELECT list_date,delist_date,is_retracted FROM md.instrument_listing_rev
                        WHERE instrument_id=i.instrument_id AND release_id<=:w ORDER BY release_id DESC LIMIT 1
                    ) prior WHERE NOT is_retracted
                ) listing ON true
            ), calendar AS (
                SELECT DISTINCT ON(exchange,trade_date) exchange,trade_date,is_open,is_retracted
                FROM md.calendar_rev WHERE trade_date BETWEEN :start AND :end AND release_id<=:w
                  AND exchange IN (SELECT exchange FROM universe)
                ORDER BY exchange,trade_date,release_id DESC
            ), expected AS (
                SELECT u.symbol,greatest(0,u.until-u.since+1) AS natural_days,
                       count(c.trade_date) AS known_days,count(*) FILTER (WHERE c.is_open) AS open_days
                FROM universe u LEFT JOIN calendar c ON c.exchange=u.exchange
                     AND c.trade_date BETWEEN u.since AND u.until AND NOT c.is_retracted
                GROUP BY u.symbol,u.since,u.until
            ), observed AS (
                SELECT symbol,min(trade_date)::text AS first,max(trade_date)::text AS last,
                   max(trade_date) FILTER (WHERE archive_status='archived')::text AS archived,
                   max(trade_date) FILTER (WHERE status='quoted')::text AS quoted,
                   count(*) AS total, count(*) FILTER (WHERE status='pending_daily') AS pending,
                   count(*) FILTER (WHERE status='suspended') AS suspended,
                   count(*) FILTER (WHERE conflict) AS conflicts
                FROM visible GROUP BY symbol
            )
            SELECT e.*,o.first,o.last,o.archived,o.quoted,coalesce(o.total,0) AS total,
                   coalesce(o.pending,0) AS pending,coalesce(o.suspended,0) AS suspended,coalesce(o.conflicts,0) AS conflicts
            FROM expected e LEFT JOIN observed o USING(symbol) ORDER BY e.symbol
            """, page.bind);
        Map<String, Map<String,Object>> bySymbol = new LinkedHashMap<>();
        long total = 0, pending = 0, suspended = 0, conflicts = 0;
        long unpublished = 0, unknown = 0, knownClosed = 0, expectedOpen = 0;
        String lastArchive = null, lastQuote = null;
        for (var row : summary) {
            long missing = ((Number) row.get("pending")).longValue();
            long observed = ((Number) row.get("total")).longValue();
            long natural = ((Number) row.get("natural_days")).longValue();
            long known = ((Number) row.get("known_days")).longValue();
            long open = ((Number) row.get("open_days")).longValue();
            long unarchived = Math.max(0, open-observed), calendarGap = natural-known;
            String archived = (String) row.get("archived"), quoted = (String) row.get("quoted");
            if (archived != null && (lastArchive == null || archived.compareTo(lastArchive) > 0)) lastArchive = archived;
            if (quoted != null && (lastQuote == null || quoted.compareTo(lastQuote) > 0)) lastQuote = quoted;
            total += observed;
            unpublished += unarchived;
            unknown += calendarGap;
            knownClosed += known-open;
            expectedOpen += open;
            pending += missing;
            suspended += ((Number) row.get("suspended")).longValue();
            conflicts += ((Number) row.get("conflicts")).longValue();
            var details = new LinkedHashMap<String,Object>();
            details.put("status", coverageStatus(observed, missing, unarchived, calendarGap, known-open));
            details.put("unpublishedOpenStockDays", unarchived);
            details.put("unknownCalendarStockDays", calendarGap);
            details.put("firstCoveredDate", row.get("first"));
            details.put("lastCoveredDate", row.get("last"));
            details.put("lastArchivedDate", archived);
            details.put("lastQuotedDate", quoted);
            details.put("pendingStockDays", missing);
            bySymbol.put((String) row.get("symbol"), details);
        }
        page.result.put("lastArchivedDate", lastArchive);
        page.result.put("lastQuotedDate", lastQuote);
        page.result.put("coverage", Map.of(
                "status", coverageStatus(total, pending, unpublished, unknown, knownClosed),
                "expectedStockDays", expectedOpen, "publishedStockDays", total,
                "unpublishedOpenStockDays", unpublished, "unknownCalendarStockDays", unknown,
                "pendingStockDays", pending, "bySymbol", bySymbol,
                "suspendedStockDays", suspended, "quoteSuspensionConflicts", conflicts));
    }

    private static String coverageStatus(long observed, long pending, long unpublished, long unknown, long closed) {
        if (observed > 0) return pending + unpublished + unknown > 0 ? "partial" : "complete";
        return closed > 0 && unpublished + unknown == 0 ? "closed" : "unpublished";
    }

    /** Actual quotes at the requested release, independently of venue calendar and archive certification. */
    void observedBars(QueryPage page, String symbol) {
        page.bind.addValue("symbol", symbol);
        List<String> keys = page.keys(1);
        String after = "";
        if (!keys.isEmpty()) {
            page.bind.addValue("afterDay", LocalDate.parse(keys.get(0)));
            after = " AND b.trade_date > :afterDay";
        }
        var rows = sql.query("""
            SELECT d.*,s.source,p.visibility_observed_at
            FROM md.instrument i JOIN md.instrument_route r USING(instrument_id)
            JOIN LATERAL (
                SELECT DISTINCT ON(b.trade_date) b.*
                FROM md.daily_bar_rev b WHERE b.instrument_id=r.instrument_id AND b.shard_id=r.shard_id
                  AND b.release_id<=:w AND b.trade_date BETWEEN :start AND :end
            """ + after + """
                ORDER BY b.trade_date,b.release_id DESC
            ) d ON NOT d.is_retracted
            JOIN md.source_batch s ON s.batch_id=d.batch_id JOIN md.publication p ON p.release_id=d.release_id
            WHERE i.symbol=:symbol ORDER BY d.trade_date LIMIT :take
            """, page.bind, (rs, i) -> {
            String day = rs.getString("trade_date");
            var bar = prices(rs);
            bar.put("volumeLots", rs.getString("volume_lots"));
            return new QueryPage.Row(Map.of("symbol", symbol, "tradeDate", day, "bar", bar,
                    "barSource", rs.getString("source"), "barRelease", rs.getLong("release_id"),
                    "barAvailableAt", QueryPage.observed(MinuteQueries.instant(rs, "visibility_observed_at"))),
                    List.of(day));
        });
        page.finish(rows, QueryCursor.Mode.PAGE, false);
    }

    void daily(QueryPage page) {
        String after = "";
        List<String> keys = page.keys(2);
        if (!keys.isEmpty()) {
            page.bind.addValue("day", LocalDate.parse(keys.get(0))).addValue("stockId", Long.parseLong(keys.get(1)));
            after = " WHERE (trade_date,instrument_id) > (:day,:stockId)";
        }
        var rows = sql.query(COVERAGE + ", slice AS (SELECT * FROM visible " + after + """
                ORDER BY trade_date,instrument_id LIMIT :take)
            SELECT c.*,d.open_px,d.high_px,d.low_px,d.close_px,d.volume_shares,d.volume_lots,
                   d.amount_cny,d.amount_thousand_cny,d.after_hours_volume_shares,d.after_hours_amount_cny,
                   d.quantity_missing_reason,d.release_id AS bar_version,d.batch_id AS bar_batch,
                   d.is_retracted AS bar_retracted,f.adj_factor,f.release_id AS factor_version,f.is_retracted AS factor_retracted,
                   f.batch_id AS factor_batch,db.source AS bar_source,fb.source AS factor_source,
                   bp.visibility_observed_at AS bar_available,fp.visibility_observed_at AS factor_available
            FROM slice c
            LEFT JOIN LATERAL (
                SELECT * FROM md.daily_bar_rev
                WHERE shard_id=c.shard_id AND instrument_id=c.instrument_id AND trade_date=c.trade_date AND release_id<=:w
                ORDER BY release_id DESC LIMIT 1
            ) d ON true
            LEFT JOIN LATERAL (
                SELECT adj_factor,release_id,batch_id,is_retracted FROM md.factor_rev
                WHERE shard_id=c.shard_id AND instrument_id=c.instrument_id AND trade_date=c.trade_date AND release_id<=:w
                ORDER BY release_id DESC LIMIT 1
            ) f ON true
            LEFT JOIN md.source_batch db ON db.batch_id=d.batch_id
            LEFT JOIN md.source_batch fb ON fb.batch_id=f.batch_id
            LEFT JOIN md.publication bp ON bp.release_id=d.release_id
            LEFT JOIN md.publication fp ON fp.release_id=f.release_id
            ORDER BY c.trade_date,c.instrument_id
            """, page.bind, (rs, i) -> {
            String day = rs.getString("trade_date");
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("symbol", rs.getString("symbol"));
            row.put("tradeDate", day);
            boolean quoted = rs.getObject("bar_version") != null && !rs.getBoolean("bar_retracted");
            Map<String, Object> bar = null;
            if (quoted) {
                bar = prices(rs);
                bar.put("volumeLots", rs.getString("volume_lots"));
                bar.put("amountThousandCny", rs.getString("amount_thousand_cny"));
                bar.put("afterHoursVolumeShares", rs.getString("after_hours_volume_shares"));
                bar.put("afterHoursAmountCny", rs.getString("after_hours_amount_cny"));
            }
            String factor = rs.getBoolean("factor_retracted") ? null : rs.getString("adj_factor");
            row.put("bar", bar);
            row.put("adjFactor", factor);
            row.put("coverage", rs.getString("status"));
            row.put("archiveStatus", rs.getString("archive_status"));
            row.put("researchReady", quoted && factor != null);
            row.put("quoteSuspensionConflict", rs.getBoolean("conflict"));
            row.put("barRelease", rs.getObject("bar_version"));
            row.put("barBatch", rs.getObject("bar_batch"));
            row.put("barSource", rs.getString("bar_source"));
            row.put("barAvailableAt", rs.getObject("bar_version")==null ? null
                    : QueryPage.observed(MinuteQueries.instant(rs, "bar_available")));
            row.put("factorRelease", rs.getObject("factor_version"));
            row.put("factorBatch", rs.getObject("factor_batch"));
            row.put("factorSource", rs.getString("factor_source"));
            row.put("factorAvailableAt", rs.getObject("factor_version")==null ? null
                    : QueryPage.observed(MinuteQueries.instant(rs, "factor_available")));
            return new QueryPage.Row(row, List.of(day, rs.getString("instrument_id")));
        });
        page.finish(rows, QueryCursor.Mode.PAGE, false);
    }

    static Map<String, Object> prices(ResultSet rs) throws SQLException {
        Map<String, Object> bar = new LinkedHashMap<>();
        bar.put("open", rs.getString("open_px"));
        bar.put("high", rs.getString("high_px"));
        bar.put("low", rs.getString("low_px"));
        bar.put("close", rs.getString("close_px"));
        bar.put("volumeShares", rs.getString("volume_shares"));
        bar.put("amountCny", rs.getString("amount_cny"));
        bar.put("quantityMissingReason", rs.getString("quantity_missing_reason"));
        return bar;
    }
}

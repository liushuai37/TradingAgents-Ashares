package cn.tradingagents.marketdata.feed;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;

/** A bounded, operator-configured source for portfolio monitoring. Reading a receipt never contacts TuShare. */
final class AuditDisclosures {
    static final String API = "fina_audit";
    private static final DateTimeFormatter HOUR = DateTimeFormatter.ofPattern("'audit-'uuuuMMdd'T'HH", Locale.ROOT)
            .withZone(ZoneOffset.UTC);
    private final FeedQueue queue;
    private final ObjectMapper mapper;

    AuditDisclosures(FeedQueue queue, ObjectMapper mapper) {
        this.queue = queue;
        this.mapper = mapper;
    }

    static List<Map<String,String>> normalize(FeedTask task, List<Map<String,String>> rows) {
        var distinct = new TreeMap<String, Map<String,String>>();
        for (var row : rows) {
            if (row.get("audit_result") == null || row.get("audit_result").isBlank())
                throw new IllegalArgumentException("Source omitted the audit opinion");
            try {
                LocalDate announcement = LocalDate.parse(row.getOrDefault("ann_date", ""), FeedTask.BASIC);
                LocalDate period = LocalDate.parse(row.getOrDefault("end_date", ""), FeedTask.BASIC);
                if (!task.scope().equals(row.get("ts_code")) || announcement.isBefore(task.from()) ||
                        announcement.isAfter(task.to()) || period.isAfter(announcement))
                    throw new IllegalArgumentException("Audit row does not belong to the requested publication window");
            } catch (DateTimeException | NullPointerException ex) {
                throw new IllegalArgumentException("Invalid audit publication or reporting date");
            }
            String key = row.get("ann_date") + "/" + row.get("end_date");
            var previous = distinct.putIfAbsent(key, new TreeMap<>(row));
            if (previous != null && !previous.equals(row))
                throw new IllegalArgumentException("Conflicting audit rows in one publication");
        }
        return List.copyOf(distinct.values());
    }

    Map<String,Object> request(String symbol, LocalDate from, LocalDate to, Instant now) {
        if (to.isAfter(now.atZone(FeedTask.SHANGHAI).toLocalDate()))
            throw new IllegalArgumentException("Future audit announcement date");
        String reason = unavailable();
        if (reason != null) return Map.of("state","unavailable","reason",reason);
        String requestId = HOUR.format(now);
        return queue.tx.execute(status -> {
            queue.add(new FeedTask(queue.config.source(), API, symbol, from, to, "", requestId, 40));
            return read(symbol, from, to, requestId);
        });
    }

    private String unavailable() {
        if (!queue.config.enabled()) return "feed_disabled";
        boolean authorized = queue.enabled.stream()
                .anyMatch(alias -> queue.config.accounts().get(alias).apis().contains(API));
        return authorized ? null : "no_authorized_account";
    }

    void save(FeedQueue.Lease lease, List<Map<String,String>> rows) {
        String json;
        try {
            json = mapper.writeValueAsString(rows);
        } catch (JsonProcessingException ex) {
            throw new IllegalStateException("Unable to encode audit disclosure packet", ex);
        }
        String symbol = lease.task().scope();
        String digest = queue.db.queryForObject("select encode(sha256(convert_to(?, 'UTF8')), 'hex')", String.class, json);
        queue.db.update("""
                insert into md.audit_disclosure_packet(shard_id,symbol,digest,rows)
                values(md.symbol_shard_v1(?),?,?,?::jsonb) on conflict do nothing
                """, symbol, symbol, digest, json);
        queue.db.update("""
                insert into md.audit_disclosure_receipt(job_key,attempt_id,shard_id,symbol,digest)
                values(?,current_setting('md.feed_attempt_id')::bigint,md.symbol_shard_v1(?),?,?)
                """, lease.task().key(), symbol, symbol, digest);
    }

    Map<String,Object> read(String symbol, LocalDate from, LocalDate to, String requestId) {
        var found = queue.db.query("""
                select j.round, j.state, j.reason, r.available_at, r.digest, p.rows::text
                from md.feed_job j left join md.audit_disclosure_receipt r using (job_key)
                left join md.audit_disclosure_packet p on p.shard_id=md.symbol_shard_v1(?)
                    and p.shard_id=r.shard_id and p.symbol=r.symbol and p.digest=r.digest
                where j.api='fina_audit' and j.source=? and j.scope=? and j.from_day=? and j.to_day=?
                    and (cast(? as text) is null or j.round=?) order by j.round desc limit 1
                """, (r, ignored) -> {
            var result = new LinkedHashMap<String,Object>();
            result.put("source", queue.config.source());
            result.put("dataset", API);
            result.put("symbol", symbol);
            result.put("from", from.toString());
            result.put("to", to.toString());
            result.put("requestId", r.getString("round"));
            String state = r.getString("state");
            String cause = r.getString("reason");
            if (cause != null) result.put("reason", cause.toLowerCase(Locale.ROOT));
            if (state.equals("done") && r.getString("digest") != null) {
                result.put("state", "complete");
                result.put("availableAt", r.getTimestamp("available_at").toInstant().toString());
                result.put("dataVersion", r.getString("digest"));
                try {
                    result.put("rows", mapper.readTree(r.getString("rows")));
                } catch (JsonProcessingException ex) {
                    throw new IllegalStateException("Unreadable audit receipt", ex);
                }
                result.put("nextCursor", null);
            } else {
                result.put("state", switch (state) {
                    case "ready" -> "queued";
                    case "running", "blocked" -> state;
                    default -> "failed";
                });
            }
            return result;
        }, symbol, queue.config.source(), symbol, from, to, requestId, requestId);
        if (!found.isEmpty()) return found.get(0);
        String reason = unavailable();
        return reason == null ? Map.of("state","not_requested") : Map.of("state","unavailable","reason",reason);
    }
}

package cn.tradingagents.marketdata.feed;

import java.time.Duration;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZonedDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.ResultSetExtractor;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

/** Read the collector's committed jobs and receipts separately from the published market facts. */
@Service
public class DailyCollectionMonitor {
    private static final List<String> DATASETS = List.of("daily", "adj_factor", "suspend_d");
    private static final int MAX_ISSUES = 20;
    private final NamedParameterJdbcTemplate db;
    private final FeedProperties config;
    private final FeedScheduler scheduler;

    public DailyCollectionMonitor(JdbcTemplate db, FeedProperties config, FeedScheduler scheduler) {
        this.db = new NamedParameterJdbcTemplate(db);
        this.config = config;
        this.scheduler = scheduler;
    }

    public record Exchange(String exchange, String calendar, int targetSymbols) {}
    public record Issue(String symbol, String state, String reason, String traceId) {}
    public record Summary(String dataset, int expected, int stored, int complete, int noEvent,
                          int suspended, int missing, int pending, int running, int failed, int blocked,
                          int unplanned, int unverified, List<Issue> issues) {}
    public record Report(String tradeDate, String asOf, String source, String feedState, String phase,
                         String cutoff, List<Exchange> exchanges, List<Summary> datasets) {}

    private static final String SYMBOLS = """
        WITH listing AS (
            SELECT DISTINCT ON (l.instrument_id) i.symbol,l.is_retracted,l.list_date,l.delist_date
            FROM md.instrument_listing_rev l JOIN md.instrument i USING(instrument_id)
            WHERE (:all OR i.symbol IN (:symbols))
            ORDER BY l.instrument_id,l.release_id DESC
        ), targets AS (
            SELECT symbol FROM listing WHERE NOT is_retracted AND list_date<=:day
              AND (delist_date IS NULL OR delist_date>=:day)
            UNION
            -- Offline imports carry coverage but do not install a stock directory.
            SELECT f.symbol FROM md.frozen_import f WHERE NOT :all AND f.symbol IN (:symbols)
              AND :day BETWEEN f.range_start AND f.range_end
              AND NOT EXISTS (SELECT FROM listing l WHERE l.symbol=f.symbol)
        ), jobs AS (
            SELECT DISTINCT ON (scope,api) j.*
            FROM md.feed_job j JOIN targets t ON t.symbol=j.scope
            WHERE j.source=:source AND j.api IN ('daily','adj_factor','suspend_d') AND j.api IN (:datasets)
              AND daterange(j.from_day,j.to_day,'[]') @> CAST(:day AS date) AND j.state<>'split'
              AND (j.round IN ('history','eod') OR j.round ~ '^repair:[0-9]+$')
            ORDER BY scope,api,
              CASE WHEN j.round LIKE 'repair:%' THEN 2 WHEN j.round='eod' THEN 1 ELSE 0 END DESC,
              CASE WHEN j.round LIKE 'repair:%' THEN substr(j.round,8)::integer ELSE 0 END DESC,
              j.due_at DESC,j.job_key
        ), facts AS (
            SELECT f.symbol,f.dataset,bool_and(left(f.row_key,2)='S:' AND f.canonical->>'suspend_timing'='') AS full_day
            FROM md.fact_head f JOIN targets t USING(symbol)
            WHERE f.trade_date=:day AND f.dataset IN ('daily','adj_factor','suspend_d')
              AND f.dataset IN (:datasets) AND NOT f.is_retracted
            GROUP BY f.symbol,f.dataset
        )
        SELECT t.symbol,k.dataset,f.symbol IS NOT NULL AS stored,coalesce(f.full_day,false) AS full_day,
               j.state,j.reason,a.trace_id,a.finished_at,j.lease_until,
               CASE WHEN b.row_count=0 THEN false
                    WHEN j.from_day=j.to_day AND b.row_count>0 THEN true
                    WHEN b.batch_id IS NOT NULL AND EXISTS (
                        SELECT FROM md.source_projection p WHERE p.endpoint=k.dataset AND p.symbol=t.symbol
                          AND p.trade_date=:day AND p.batch_id=b.batch_id AND NOT p.is_retracted
                    ) THEN true END AS returned
        FROM targets t CROSS JOIN (VALUES ('daily'),('adj_factor'),('suspend_d')) AS k(dataset)
        LEFT JOIN facts f ON f.symbol=t.symbol AND f.dataset=k.dataset
        LEFT JOIN jobs j ON j.scope=t.symbol AND j.api=k.dataset
        LEFT JOIN md.feed_attempt a ON a.job_key=j.job_key AND a.generation=j.generation
        LEFT JOIN md.source_batch b ON b.feed_attempt_id=a.attempt_id AND b.endpoint=k.dataset
          AND b.source=:source AND a.outcome='ok'
        WHERE k.dataset IN (:datasets)
        ORDER BY t.symbol,k.dataset
        """;

    record Receipt(String state, String reason, String traceId, Boolean returned, boolean stored, boolean fullDay,
                   OffsetDateTime finishedAt, OffsetDateTime leaseUntil) {
        Receipt(String state, String reason, String traceId, Boolean returned, boolean stored, boolean fullDay) {
            this(state, reason, traceId, returned, stored, fullDay, null, null);
        }
    }

    private record Basis(OffsetDateTime asOf, Map<String, String> calendar, Map<String, Map<String, Receipt>> symbols,
                         String feedState, boolean due, String phase) {}

    private Basis basis(LocalDate day, List<String> datasets) {
        OffsetDateTime now = ZonedDateTime.now(FeedTask.SHANGHAI).toOffsetDateTime();
        var calendar = new TreeMap<String, String>();
        if (config.symbols().contains("*")) {
            for (String ex : List.of("SSE", "SZSE", "BSE")) calendar.put(ex, "unknown");
        } else {
            for (String symbol : config.symbols()) calendar.put(FeedTask.exchange(symbol), "unknown");
        }
        db.query("""
            SELECT DISTINCT ON(exchange) exchange,is_open,is_retracted FROM md.calendar_rev
            WHERE trade_date=:day ORDER BY exchange,release_id DESC
            """, Map.of("day", day), (ResultSetExtractor<Void>) rs -> {
                while (rs.next()) {
                    if (!rs.getBoolean("is_retracted")) calendar.replace(rs.getString("exchange"),
                            rs.getBoolean("is_open") ? "open" : "closed");
                }
                return null;
            });
        var params = Map.of("source", config.source(), "day", day, "all", config.symbols().contains("*"),
                "symbols", config.symbols().isEmpty() ? List.of("*") : config.symbols(), "datasets", datasets);
        var symbols = new TreeMap<String, Map<String, Receipt>>();
        db.query(SYMBOLS, params, (ResultSetExtractor<Void>) rs -> {
            while (rs.next()) {
                var row = new Receipt(rs.getString("state"), rs.getString("reason"), rs.getString("trace_id"),
                        rs.getObject("returned", Boolean.class), rs.getBoolean("stored"), rs.getBoolean("full_day"),
                        rs.getObject("finished_at", OffsetDateTime.class), rs.getObject("lease_until", OffsetDateTime.class));
                symbols.computeIfAbsent(rs.getString("symbol"), k -> new LinkedHashMap<>()).put(rs.getString("dataset"), row);
            }
            return null;
        });
        String feedState = !config.enabled() ? "disabled" : scheduler.isRunning() ? "running" : "idle";
        boolean due = !now.isBefore(day.atTime(FeedPlanner.DAILY_CUTOFF).atZone(FeedTask.SHANGHAI).toOffsetDateTime());
        String phase = calendar.isEmpty() || calendar.containsValue("unknown") ? "calendar_unknown"
                : !calendar.containsValue("open") ? "closed" : due ? "due" : "before_cutoff";
        return new Basis(now, calendar, symbols, feedState, due, phase);
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public Report read(LocalDate day) {
        var basis = basis(day, DATASETS);
        var exchangeCounts = new TreeMap<String, Integer>();
        for (String symbol : basis.symbols.keySet()) exchangeCounts.merge(FeedTask.exchange(symbol), 1, Integer::sum);
        var exchanges = basis.calendar.entrySet().stream().map(e -> new Exchange(e.getKey(), e.getValue(),
                exchangeCounts.getOrDefault(e.getKey(), 0))).toList();
        var datasets = DATASETS.stream().map(dataset -> summarize(dataset, basis.symbols, basis.calendar,
                basis.due && basis.feedState.equals("running"))).toList();
        return new Report(day.toString(), basis.asOf.toString(), config.source(), basis.feedState, basis.phase,
                FeedPlanner.DAILY_CUTOFF.toString(), exchanges, datasets);
    }

    private static final String ATTEMPT_FROM = """
        FROM md.feed_job j JOIN md.feed_attempt a ON a.job_key=j.job_key
        WHERE j.source=:source AND j.api=:dataset AND j.api IN ('daily','adj_factor','suspend_d')
          AND daterange(j.from_day,j.to_day,'[]') @> CAST(:day AS date)
          AND (j.round IN ('history','eod') OR j.round ~ '^repair:[0-9]+$')
        """;

    private record Activity(OffsetDateTime first, int attempts) {}
    private static final Activity NOT_STARTED = new Activity(null, 0);
    private static final int RECENT_ATTEMPTS = 5;

    private Map<String, Activity> activity(LocalDate day, String dataset) {
        var result = new HashMap<String, Activity>();
        var params = Map.of("source", config.source(), "day", day, "dataset", dataset,
                "all", config.symbols().contains("*"), "symbols", config.symbols().isEmpty() ? List.of("*") : config.symbols());
        db.query("SELECT j.scope, min(a.started_at) AS first, count(*) AS attempts " + ATTEMPT_FROM
                        + " AND (:all OR j.scope IN (:symbols)) GROUP BY j.scope", params, (ResultSetExtractor<Void>) rs -> {
            while (rs.next()) result.put(rs.getString("scope"),
                    new Activity(rs.getObject("first", OffsetDateTime.class), rs.getInt("attempts")));
            return null;
        });
        return result;
    }

    private Map<String, List<CollectionMonitorData.Attempt>> recentAttempts(LocalDate day, String dataset,
                                                                           List<String> page, OffsetDateTime asOf) {
        var result = new HashMap<String, List<CollectionMonitorData.Attempt>>();
        if (page.isEmpty()) return result;
        var sql = """
            SELECT * FROM (
                SELECT j.scope,j.round,j.slot,j.from_day,j.to_day,
                       (j.state='running' AND j.generation=a.generation AND j.lease_until>:asOf) AS leased,
                       a.account_alias,a.started_at,
                       a.finished_at,a.outcome,a.trace_id,
                       row_number() OVER (PARTITION BY j.scope ORDER BY a.started_at DESC,a.attempt_id DESC) AS rank
            """ + ATTEMPT_FROM + """
                  AND j.scope IN (:page)
            ) recent WHERE rank<=:maxRows ORDER BY scope,rank
            """;
        var params = Map.of("source", config.source(), "day", day, "dataset", dataset,
                "page", page, "maxRows", RECENT_ATTEMPTS, "asOf", asOf);
        db.query(sql, params, (ResultSetExtractor<Void>) rs -> {
            while (rs.next()) {
                var start = rs.getObject("started_at", OffsetDateTime.class);
                var finish = rs.getObject("finished_at", OffsetDateTime.class);
                String outcome = rs.getString("outcome");
                boolean live = outcome == null && finish == null && rs.getBoolean("leased");
                if (outcome == null) outcome = live ? "running" : "lease_expired";
                String slot = rs.getString("slot");
                var from = rs.getObject("from_day", LocalDate.class);
                var to = rs.getObject("to_day", LocalDate.class);
                if (!from.equals(to)) slot = from + "/" + to;
                result.computeIfAbsent(rs.getString("scope"), k -> new ArrayList<>()).add(
                        new CollectionMonitorData.Attempt(dataset, rs.getString("round"), slot, rs.getString("account_alias"),
                                format(start), format(finish), elapsed(start, live ? asOf : finish),
                                outcome, rs.getString("trace_id")));
            }
            return null;
        });
        return result;
    }

    private static String format(OffsetDateTime time) {
        return time == null ? null : time.toString();
    }

    private static Long elapsed(OffsetDateTime start, OffsetDateTime end) {
        return start == null || end == null ? null : Math.max(0, Duration.between(start, end).toMillis());
    }

    private static boolean successful(Outcome outcome) {
        return Set.of("complete", "noEvent", "suspended").contains(outcome.state);
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public CollectionMonitorData.Group readGroup(LocalDate day, String dataset, String symbol, int offset, int limit) {
        return readGroup(day, dataset, symbol, offset, limit, "all");
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public CollectionMonitorData.Group readGroup(LocalDate day, String dataset, String symbol, int offset, int limit,
                                                String result) {
        if (!DATASETS.contains(dataset)) throw new IllegalArgumentException("unknown daily dataset");
        // An empty bar/factor response is qualified using that day's suspension and daily-bar evidence.
        var requiredReceipts = switch (dataset) {
            case "suspend_d" -> List.of("suspend_d");
            case "daily" -> List.of("daily", "suspend_d");
            default -> DATASETS;
        };
        var basis = basis(day, requiredReceipts);
        var eligible = new LinkedHashMap<String, Outcome>();
        var matches = new ArrayList<String>();
        long stockExpected = basis.due ? 1L : 0L;
        for (var entry : basis.symbols.entrySet()) {
            String stock = entry.getKey();
            if (!"open".equals(basis.calendar.get(FeedTask.exchange(stock)))) continue;
            var status = basis.due ? outcome(dataset, entry.getValue()) : new Outcome("before_cutoff", null);
            var leaseUntil = entry.getValue().get(dataset).leaseUntil;
            if ("running".equals(status.state) && (leaseUntil == null || !leaseUntil.isAfter(basis.asOf)))
                status = new Outcome("lease_expired", "lease_expired");
            eligible.put(stock, status);
            if ((symbol == null || stock.startsWith(symbol)) && CollectionMonitorData.matchesResult(result,
                    stockExpected, successful(status) ? 1L : 0L, "failed".equals(status.state) ? 1L : 0L)) {
                matches.add(stock);
            }
        }
        var page = matches.stream().skip(offset).limit(limit).toList();
        var pageSymbols = Set.copyOf(page);
        var recent = recentAttempts(day, dataset, page, basis.asOf);
        var activity = eligible.isEmpty() ? Map.<String, Activity>of() : activity(day, dataset);
        var rows = new ArrayList<CollectionMonitorData.Stock>();
        long expected = basis.due ? eligible.size() : 0;
        long succeeded = 0, failed = 0;
        OffsetDateTime first = null, last = null;
        boolean allFinished = expected > 0;
        boolean hasLiveWork = false;
        for (var entry : eligible.entrySet()) {
            String stock = entry.getKey();
            var status = entry.getValue();
            var receipts = basis.symbols.get(stock);
            var job = receipts.get(dataset);
            boolean success = successful(status), failure = "failed".equals(status.state);
            if (success) succeeded++;
            if (failure) failed++;
            var work = activity.getOrDefault(stock, NOT_STARTED);
            if (work.first != null && (first == null || first.isAfter(work.first))) first = work.first;
            // A finished request can leave the day's data unverified. Its recorded execution has still ended.
            boolean executionFinished = "done".equals(job.state) || failure;
            OffsetDateTime finish = executionFinished ? job.finishedAt : null;
            boolean live = "running".equals(status.state) || (basis.feedState.equals("running")
                    && ("ready".equals(job.state) || "blocked".equals(job.state)));
            hasLiveWork |= live;
            if ("suspended".equals(status.state) && finish != null) {
                // This stock is settled only once both the empty response and the suspension receipt exist.
                var confirmed = receipts.get("suspend_d").finishedAt;
                finish = confirmed == null || confirmed.isAfter(finish) ? confirmed : finish;
            }
            if (finish == null) allFinished = false;
            else if (last == null || last.isBefore(finish)) last = finish;
            if (pageSymbols.contains(stock)) {
                var span = elapsed(work.first, live ? basis.asOf : finish);
                rows.add(new CollectionMonitorData.Stock(stock, status.state, status.reason,
                        stockExpected, success ? 1L : 0L, failure ? 1L : 0L, job.stored ? 1L : 0L,
                        format(work.first), format(finish), span, work.attempts, recent.getOrDefault(stock, List.of())));
            }
        }
        OffsetDateTime groupEnd = allFinished ? last : null;
        return new CollectionMonitorData.Group(dataset, day.toString(), config.source(), format(basis.asOf),
                basis.phase, basis.feedState, expected, succeeded, failed, format(first), format(groupEnd),
                elapsed(first, hasLiveWork ? basis.asOf : groupEnd), matches.size(), rows);
    }

    private record Outcome(String state, String reason) {}
    private static final Set<String> JOB_REASONS = Set.of("RATE", "PERMISSION", "TOKEN", "TRANSIENT", "TRUNCATED",
            "INVALID", "attempt_limit", "no_authorized_account", "quota_or_concurrency", "truncated_unsplittable");

    private static Outcome outcome(String dataset, Map<String, Receipt> rows) {
        Receipt job = rows.get(dataset);
        if (job.state == null) return new Outcome("unplanned", "not_scheduled");
        if (!job.state.equals("done")) {
            String state = job.state.equals("ready") ? "pending" : job.state;
            String reason = job.reason != null && JOB_REASONS.contains(job.reason) ? job.reason : state;
            return new Outcome(state, reason);
        }
        if (job.returned == null) return new Outcome("unverified", "no_day_receipt");
        if (job.returned) return job.stored ? new Outcome("complete", null) : new Outcome("missing", "no_stored_row");
        if (dataset.equals("suspend_d")) return new Outcome("noEvent", null);
        Receipt suspension = rows.get("suspend_d");
        if (!rows.get("daily").stored && Boolean.TRUE.equals(suspension.returned) && suspension.fullDay)
            return new Outcome("suspended", null);
        if (!rows.get("daily").stored && suspension.returned == null)
            return new Outcome("pending", "awaiting_suspension_check");
        return new Outcome("missing", dataset.equals("daily") ? "no_daily_bar" : "no_adjustment_factor");
    }

    static Summary summarize(String dataset, Map<String, Map<String, Receipt>> symbols,
                             Map<String, String> calendar, boolean reportUnplanned) {
        int expected = 0, stored = 0;
        Map<String, Integer> counts = new LinkedHashMap<>();
        List<Issue> issues = new ArrayList<>();
        for (var entry : symbols.entrySet()) {
            String symbol = entry.getKey();
            if (!"open".equals(calendar.get(FeedTask.exchange(symbol)))) continue;
            expected++;
            var row = entry.getValue().get(dataset);
            if (row.stored) stored++;
            var status = outcome(dataset, entry.getValue());
            counts.merge(status.state, 1, Integer::sum);
            boolean include = status.reason != null && !status.state.equals("running")
                    && (!status.state.equals("pending") || !status.reason.equals("pending"))
                    && (!status.state.equals("unplanned") || reportUnplanned);
            if (include && issues.size() < MAX_ISSUES)
                issues.add(new Issue(symbol, status.state, status.reason, row.traceId));
        }
        int noEvent = counts.getOrDefault("noEvent", 0), suspended = counts.getOrDefault("suspended", 0);
        return new Summary(dataset, expected, stored, counts.getOrDefault("complete", 0) + noEvent + suspended,
                noEvent, suspended, counts.getOrDefault("missing", 0), counts.getOrDefault("pending", 0),
                counts.getOrDefault("running", 0), counts.getOrDefault("failed", 0), counts.getOrDefault("blocked", 0),
                counts.getOrDefault("unplanned", 0), counts.getOrDefault("unverified", 0), List.copyOf(issues));
    }
}

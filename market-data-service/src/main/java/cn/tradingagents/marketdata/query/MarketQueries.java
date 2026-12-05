package cn.tradingagents.marketdata.query;

import cn.tradingagents.marketdata.http.MarketHttpProperties;
import cn.tradingagents.marketdata.query.bo.DailyBarsQuery;
import cn.tradingagents.marketdata.query.bo.DateRange;
import cn.tradingagents.marketdata.query.bo.IndexCatalogQuery;
import cn.tradingagents.marketdata.query.bo.IndexDailyQuery;
import cn.tradingagents.marketdata.query.bo.IndexKind;
import cn.tradingagents.marketdata.query.bo.IndustryMembershipQuery;
import cn.tradingagents.marketdata.query.bo.MinuteBarsQuery;
import cn.tradingagents.marketdata.query.bo.PageRequest;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
@ConditionalOnProperty(name = MarketHttpProperties.ENABLED, matchIfMissing = true)
@Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
public class MarketQueries {
    private static final String DEFAULT_PRINCIPAL = "market-reader";

    private record Version(String epoch, long water) {}
    private record Day(String state, Long sealedAt) {}

    private final JdbcTemplate jdbc;
    private final DailyQueries dailyQueries;
    private final MinuteQueries minuteQueries;
    private final IndexQueries indexQueries;
    private final QueryCursor tokens;

    public MarketQueries(JdbcTemplate jdbc, ObjectMapper json, @Value("${market.cursor-secret}") String secret) {
        this.jdbc = jdbc;
        NamedParameterJdbcTemplate named = new NamedParameterJdbcTemplate(jdbc);
        this.dailyQueries = new DailyQueries(named, json);
        this.minuteQueries = new MinuteQueries(named);
        this.indexQueries = new IndexQueries(named);
        this.tokens = new QueryCursor(json, secret);
    }

    public Object daily(Map<String, String> params) {
        return daily(DailyBarsQuery.from(params));
    }

    public Object daily(Map<String, String> params, String principal) {
        return daily(DailyBarsQuery.from(params), principal);
    }

    public Object daily(DailyBarsQuery query) {
        return daily(query, DEFAULT_PRINCIPAL);
    }

    private Object daily(DailyBarsQuery query, String principal) {
        var symbols = query.symbols();
        var from = query.range().from();
        var to = query.range().to();
        String part = query.part() == null ? "" : query.part().wireName();
        if (query.revisions() && query.afterVersion() != null) part = query.afterVersion();
        String scope = tokens.scope(principal, "daily-" + query.projection(), symbols, from.toString(), to.toString(), part);
        QueryPage page = readPage(query.page(), scope);
        page.bind.addValue("symbols", symbols).addValue("start", from).addValue("end", to);
        page.result.put("request", Map.of("symbols", symbols, "from", from, "to", to, "projection", query.projection()));
        if (query.revisions()) {
            Long after = query.afterVersion() == null ? null : version(query.afterVersion(), null,
                    new Version(page.epoch, page.upper), null);
            dailyQueries.sourceRevisions(page, symbols.get(0), after);
            return page.result;
        }
        page.result.put("units", Map.of("prices", "CNY", "volumeLots", "lot", "volumeShares", "share",
                "amountThousandCny", "thousand_CNY", "amountCny", "CNY", "timezone", "Asia/Shanghai"));
        if (query.observedBars()) {
            dailyQueries.observedBars(page, symbols.get(0));
            return page.result;
        }
        dailyQueries.coverage(page, symbols);
        if (query.part() == null) dailyQueries.daily(page);
        else dailyQueries.projection(page, symbols.get(0), query.part());
        return page.result;
    }

    public Object minutes(Map<String, String> params) {
        return minutes(MinuteBarsQuery.from(params));
    }

    public Object minutes(Map<String, String> params, String principal) {
        return minutes(MinuteBarsQuery.from(params), principal);
    }

    public Object minutes(MinuteBarsQuery query) {
        return minutes(query, DEFAULT_PRINCIPAL);
    }

    private Object minutes(MinuteBarsQuery query, String principal) {
        var symbols = query.symbols();
        var day = query.tradeDate();
        boolean snapshot = query.mode() == MinuteBarsQuery.Mode.SNAPSHOT;
        String scope = tokens.scope(principal, "minute", symbols, day.toString(), day.toString(), "");
        var cursor = tokens.decode(query.page().cursor(), scope);
        if (!snapshot && cursor == null) throw QueryException.invalid("Begin with a minute snapshot and use its resumeCursor.");
        if (cursor != null && snapshot != (cursor.mode() == QueryCursor.Mode.PAGE)) throw QueryException.mismatch();
        if (!snapshot && query.page().dataVersion() != null) throw QueryException.invalid("A changes cursor controls its own version.");

        Version head = head();
        var days = jdbc.query("SELECT state,sealed_release FROM md.minute_day WHERE trade_date=?",
                (rs, n) -> new Day(rs.getString(1), rs.getObject(2, Long.class)), day);
        Day state = days.isEmpty() ? new Day("unpublished", null) : days.get(0);
        if ("expired".equals(state.state())) throw expired(head, day);
        long water = version(query.page().dataVersion(), cursor, head, day);
        if (state.sealedAt() != null) water = Math.min(water, state.sealedAt());
        QueryPage page = page(cursor, scope, head.epoch(), water, query.page().pageSize());
        page.bind.addValue("symbols", symbols).addValue("day", day);
        page.result.put("request", Map.of("symbols", symbols, "tradeDate", day, "mode", query.mode().wireName()));
        page.result.put("units", Map.of("prices", "CNY", "volumeShares", "share", "amountCny", "CNY", "timezone", "Asia/Shanghai"));
        // No source coverage ledger exists for unauthorised or unsampled minute intervals.
        page.result.put("coverage", Map.of("status", days.isEmpty() ? "unpublished" : "observed_only", "dayState", state.state()));
        if (snapshot) minuteQueries.snapshot(page, symbols);
        else minuteQueries.changes(page, symbols);
        return page.result;
    }

    public Object indices(Map<String, String> params) {
        return indices(IndexCatalogQuery.from(params));
    }

    public Object indices(IndexCatalogQuery query) {
        var page = indexPage("indices", query.symbols(), query.kind(), null, query.page());
        indexQueries.catalog(page, !query.symbols().isEmpty(), query.kind() != null);
        return page.result;
    }

    public Object indexDaily(Map<String, String> params) {
        return indexDaily(IndexDailyQuery.from(params));
    }

    public Object indexDaily(IndexDailyQuery query) {
        var page = indexPage("index-daily-bars", query.symbols(), query.kind(), query.range(), query.page());
        indexQueries.bars(page, !query.symbols().isEmpty(), query.kind() != null);
        return page.result;
    }

    public Object industryMemberships(Map<String, String> params) {
        return industryMemberships(IndustryMembershipQuery.from(params));
    }

    public Object industryMemberships(IndustryMembershipQuery query) {
        var day = query.asOf();
        String index = query.indexCode();
        String scope = tokens.scope(DEFAULT_PRINCIPAL, "industry-memberships", query.symbols(), query.from().toString(), day.toString(),
                "/" + (index == null ? "" : index));
        var page = readPage(query.page(), scope);
        page.bind.addValue("symbols", query.symbols()).addValue("start", query.from()).addValue("end", day).addValue("index", index);
        var request = new LinkedHashMap<String, Object>();
        request.put("symbols", query.symbols());
        request.put("asOf", day);
        if (!query.from().equals(day)) request.put("from", query.from());
        request.put("indexCode", index);
        page.result.put("request", request);
        indexQueries.members(page, !query.symbols().isEmpty(), index != null);
        return page.result;
    }

    private QueryPage indexPage(String resource, List<String> symbols, IndexKind kind, DateRange range, PageRequest request) {
        LocalDate from = range == null ? null : range.from();
        LocalDate to = range == null ? null : range.to();
        String kindName = kind == null ? null : kind.wireName();
        String scope = tokens.scope(DEFAULT_PRINCIPAL, resource, symbols, String.valueOf(from), String.valueOf(to),
                (kindName == null ? "" : kindName) + "/");
        QueryPage page = readPage(request, scope);
        page.bind.addValue("symbols", symbols).addValue("kind", kindName).addValue("start", from).addValue("end", to);
        var description = new LinkedHashMap<String, Object>();
        description.put("symbols", symbols);
        if (range != null) {
            description.put("from", from);
            description.put("to", to);
        }
        description.put("kind", kindName);
        page.result.put("request", description);
        return page;
    }

    private QueryPage readPage(PageRequest request, String scope) {
        var cursor = tokens.decode(request.cursor(), scope);
        if (cursor != null && cursor.mode() != QueryCursor.Mode.PAGE) throw QueryException.mismatch();
        Version head = head();
        long water = version(request.dataVersion(), cursor, head, null);
        return page(cursor, scope, head.epoch(), water, request.pageSize());
    }

    private Version head() {
        return jdbc.queryForObject("SELECT epoch::text, release_id FROM md.publish_head WHERE singleton",
                (rs, n) -> new Version(rs.getString(1), rs.getLong(2)));
    }

    private QueryPage page(QueryCursor.State cursor, String scope, String epoch, long water, int size) {
        var page = new QueryPage(tokens, cursor, scope, epoch, water, size);
        String timestamp = jdbc.queryForObject("SELECT visibility_observed_at FROM md.publication WHERE release_id=?",
                (rs,i) -> {
                    var observed = rs.getObject(1, java.time.OffsetDateTime.class);
                    return observed == null ? null : observed.toInstant().toString();
                }, water);
        page.result.put("availableAt", QueryPage.observed(timestamp));
        return page;
    }

    private long version(String value, QueryCursor.State cursor, Version head, LocalDate minuteDay) {
        Version given = null;
        if (value != null) {
            try {
                String[] pieces = value.split(":", -1);
                if (pieces.length != 2 || !pieces[1].matches("0|[1-9][0-9]*")) throw new IllegalArgumentException();
                given = new Version(UUID.fromString(pieces[0]).toString(), Long.parseLong(pieces[1]));
            } catch (IllegalArgumentException e) {
                throw QueryException.invalid("Invalid dataVersion.");
            }
            if (!head.epoch().equals(given.epoch()) || given.water() > head.water()) throw expired(head, minuteDay);
        }
        if (cursor == null) return given == null ? head.water() : given.water();
        if (!head.epoch().equals(cursor.epoch()) || cursor.upper() > head.water()) throw expired(head, minuteDay);
        if (given != null && given.water() != cursor.upper()) throw QueryException.mismatch();
        return cursor.mode() == QueryCursor.Mode.RESUME ? head.water() : cursor.upper();
    }

    private QueryException expired(Version head, LocalDate day) {
        Map<String, Object> details = new LinkedHashMap<>();
        details.put("epoch", head.epoch());
        details.put("currentDataVersion", head.epoch() + ":" + head.water());
        if (day != null) {
            details.put("backfillTradeDate", day.toString());
            details.put("recoveryUrl", "/v1/market/intraday-minutes/recovery");
            Map<String, Object> bounds = jdbc.queryForMap("""
                SELECT min(trade_date)::text AS oldest,max(trade_date)::text AS latest
                FROM md.minute_day WHERE state<>'expired'
                """);
            if (bounds.get("oldest") != null) {
                details.put("earliestTradeDate", bounds.get("oldest"));
                details.put("snapshotUrl", "/v1/market/intraday-minutes?mode=snapshot&tradeDate=" + bounds.get("latest"));
            }
        }
        return new QueryException(410, "CURSOR_EXPIRED", "Publication or trade date is no longer available.", details);
    }
}

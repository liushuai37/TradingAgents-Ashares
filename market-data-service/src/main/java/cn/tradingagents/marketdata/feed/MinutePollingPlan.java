package cn.tradingagents.marketdata.feed;

import java.util.*;

/** Current scheduler policy applied to the selected date's locally registered listings. */
public record MinutePollingPlan(String scope, Integer configuredStocks, int listedStocks, int openStocks,
                               int unknownCalendarStocks, String mode, String api, Integer batchSize,
                               int accounts, int quotaGroups, int workers, Long requestsPerRound,
                               Long requestsPerDay, Long minuteCeiling, Long dayCeiling, String assessment,
                               List<Venue> venues) {
    public record Venue(String exchange, String calendar, int listedStocks, Long requestsPerRound) {}

    static MinutePollingPlan calculate(FeedProperties config, List<String> aliases, boolean backfillOnly,
                                       Map<String, Boolean> calendar, Map<String, Integer> listings) {
        boolean all = config.symbols().contains("*");
        var venues = new ArrayList<Venue>();
        var selected = new LinkedHashSet<String>();
        if (all) selected.addAll(List.of("SSE", "SZSE", "BSE"));
        else config.symbols().stream().map(FeedTask::exchange).forEach(selected::add);
        String api = MinutePolling.liveApi(config, aliases);
        Integer batch = api == null ? null : MinutePolling.batchSize(api);
        int listed = 0, open = 0, unknown = 0;
        long round = 0;
        for (String exchange : selected) {
            int stocks = listings.getOrDefault(exchange, 0);
            listed += stocks;
            Boolean trading = calendar.get(exchange);
            Long requests = null;
            if (trading == null) unknown += stocks;
            else if (!trading || stocks == 0) requests = 0L;
            else {
                open += stocks;
                if (batch != null) {
                    requests = (stocks + (long) batch - 1) / batch;
                    round += requests;
                }
            }
            venues.add(new Venue(exchange, trading == null ? "unknown" : trading ? "open" : "closed", stocks, requests));
        }
        var groups = new HashMap<String, List<FeedProperties.Account>>();
        int accounts = 0;
        long parallel = 0;
        for (String alias : aliases) {
            var account = config.accounts().get(alias);
            if (api == null || !account.apis().contains(api)) continue;
            groups.computeIfAbsent(account.quotaGroup(), key -> new ArrayList<>()).add(account);
            accounts++;
            parallel += account.parallelism();
        }
        long perMinute = 0, perDay = 0;
        for (var members : groups.values()) {
            long minute = members.stream().mapToLong(a -> Math.min(a.perMinute(),
                    a.apiPerMinute().getOrDefault(api, a.perMinute()))).sum();
            long day = members.stream().mapToLong(FeedProperties.Account::perDay).sum();
            perMinute += Math.min(minute, members.get(0).groupPerMinute());
            perDay += Math.min(day, members.get(0).groupPerDay());
        }
        boolean cap = api != null;
        String mode = !config.enabled() ? "disabled" : backfillOnly ? "close_backfill_only" : "enabled";
        String assessment;
        if (listed == 0) assessment = "no_listings";
        else if (open == 0 && unknown == 0) assessment = "closed";
        else if (!cap) assessment = "no_eligible_api";
        else if (round > perMinute || 240 * round > perDay) assessment = "insufficient";
        else if (unknown > 0) assessment = "calendar_incomplete";
        else assessment = "within_ceiling";
        return new MinutePollingPlan(all ? "all" : "explicit", all ? null : Set.copyOf(config.symbols()).size(),
                listed, open, unknown, mode, api, batch, accounts, groups.size(),
                (int) Math.min(config.parallelism(), parallel), cap ? round : null, cap ? 240 * round : null,
                cap ? perMinute : null, cap ? perDay : null, assessment, List.copyOf(venues));
    }
}

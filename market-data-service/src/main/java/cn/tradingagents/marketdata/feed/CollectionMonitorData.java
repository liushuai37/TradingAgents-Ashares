package cn.tradingagents.marketdata.feed;

import java.util.List;

/** Counts describe stocks for daily jobs and closed stock-minutes for intraday collection. */
public final class CollectionMonitorData {
    private CollectionMonitorData() {}

    static boolean matchesResult(String result, long expected, Long succeeded, Long failed) {
        return switch (result) {
            case "all" -> true;
            case "success" -> expected > 0 && succeeded != null && succeeded == expected;
            case "failed" -> failed != null && failed > 0;
            case "unfinished" -> succeeded == null || failed == null || succeeded + failed < expected;
            default -> throw new IllegalArgumentException("Unknown collection result filter.");
        };
    }

    public record Group(String dataset, String tradeDate, String source, String asOf, String phase,
                        String feedState, long expected, Long succeeded, Long failed, String startedAt,
                        String finishedAt, Long elapsedMs, int matchedSymbols, List<Stock> rows,
                        MinutePollingPlan pollingPlan) {
        public Group(String dataset, String tradeDate, String source, String asOf, String phase,
                     String feedState, long expected, Long succeeded, Long failed, String startedAt,
                     String finishedAt, Long elapsedMs, int matchedSymbols, List<Stock> rows) {
            this(dataset, tradeDate, source, asOf, phase, feedState, expected, succeeded, failed,
                    startedAt, finishedAt, elapsedMs, matchedSymbols, rows, null);
        }
    }

    public record Stock(String symbol, String state, String reason, long expected, Long succeeded,
                        Long failed, Long stored, String startedAt, String finishedAt, Long elapsedMs,
                        int attemptCount, List<Attempt> attempts, String firstMissingMinute, String latestMinute) {
        public Stock(String symbol, String state, String reason, long expected, Long succeeded,
                     Long failed, Long stored, String startedAt, String finishedAt, Long elapsedMs,
                     int attemptCount, List<Attempt> attempts) {
            this(symbol, state, reason, expected, succeeded, failed, stored, startedAt, finishedAt,
                    elapsedMs, attemptCount, attempts, null, null);
        }
    }

    public record Attempt(String api, String round, String slot, String accountAlias, String startedAt,
                          String finishedAt, Long elapsedMs, String outcome, String traceId) {}
}

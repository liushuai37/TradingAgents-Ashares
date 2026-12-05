package cn.tradingagents.marketdata.feed;

import java.time.LocalDateTime;
import java.time.LocalTime;
import java.util.List;

final class MinutePolling {
    private static final LocalTime OPEN = LocalTime.of(9, 31);
    private static final LocalTime MORNING_CLOSE = LocalTime.of(11, 30);
    private static final LocalTime REOPEN = LocalTime.of(13, 1);
    private static final LocalTime CLOSE = LocalTime.of(15, 0);

    static boolean available(FeedProperties config, List<String> accounts, String api) {
        return !config.labelFor(api).equals("unverified")
                && accounts.stream().anyMatch(alias -> config.accounts().get(alias).apis().contains(api));
    }

    static String liveApi(FeedProperties config, List<String> accounts) {
        if (available(config, accounts, "rt_min")) return "rt_min";
        if (available(config, accounts, "rt_min_daily")) return "rt_min_daily";
        return null;
    }

    static int batchSize(String api) {
        return switch (api) {
            case "rt_min" -> 100;
            case "rt_min_daily" -> 1;
            default -> throw new IllegalArgumentException("Unknown stock minute API");
        };
    }

    static LocalTime latest(LocalDateTime now) {
        if (now.toLocalTime().isBefore(OPEN.plusSeconds(2))) return null;
        LocalTime target = now.minusSeconds(2).toLocalTime().withSecond(0).withNano(0);
        if (target.isAfter(CLOSE)) return CLOSE;
        if (target.isAfter(MORNING_CLOSE) && target.isBefore(REOPEN)) return MORNING_CLOSE;
        return target;
    }

    static LocalTime next(LocalTime minute) {
        return minute.equals(MORNING_CLOSE) ? REOPEN : minute.plusMinutes(1);
    }

    static LocalTime previous(LocalTime minute) {
        return minute.equals(REOPEN) ? MORNING_CLOSE : minute.minusMinutes(1);
    }

    private MinutePolling() {}
}

package cn.tradingagents.marketdata.feed;

import java.net.URI;
import java.time.LocalDate;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/** Complete announcement index responses. Source links are retained as identifiers. */
final class CompanyAnnouncements {
    static final String API = "anns_d";

    private CompanyAnnouncements() {}

    static List<Map<String,String>> normalize(FeedTask task, List<Map<String,String>> input) {
        var byUrl = new HashMap<String,Map<String,String>>();
        for (var raw : input) {
            String url = required(raw, "url");
            URI reference = URI.create(url);
            if (!("https".equalsIgnoreCase(reference.getScheme()) || "http".equalsIgnoreCase(reference.getScheme()))
                    || reference.getHost() == null || reference.getRawUserInfo() != null)
                throw new IllegalArgumentException("Expected an absolute announcement source URL");
            String date = required(raw, "ann_date");
            LocalDate day = LocalDate.parse(date, FeedTask.BASIC);
            if (!task.scope().equals(raw.get("ts_code")) || day.isBefore(task.from()) || day.isAfter(task.to()))
                throw new IllegalArgumentException("Announcement outside requested scope");
            var row = new TreeMap<String,String>();
            row.put("ann_date", date);
            row.put("ts_code", task.scope());
            row.put("name", raw.get("name"));
            row.put("title", required(raw, "title"));
            row.put("url", url);
            String publishedAt = raw.get("rec_time");
            row.put("rec_time", publishedAt == null || publishedAt.isBlank() ? null : publishedAt);
            var previous = byUrl.putIfAbsent(url, row);
            if (previous != null && !previous.equals(row))
                throw new IllegalArgumentException("Inconsistent announcement source URL");
        }
        return byUrl.values().stream().sorted(Comparator.comparing((Map<String,String> row) -> row.get("ann_date"))
                .thenComparing(row -> row.get("url"))).toList();
    }

    private static String required(Map<String,String> row, String field) {
        String value = row.get(field);
        if (value == null || value.isBlank()) throw new IllegalArgumentException("Missing announcement " + field);
        return value;
    }
}

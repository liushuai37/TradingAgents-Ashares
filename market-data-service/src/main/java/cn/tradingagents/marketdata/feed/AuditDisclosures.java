package cn.tradingagents.marketdata.feed;

import java.time.DateTimeException;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

final class AuditDisclosures {
    static final String API = "fina_audit";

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
}

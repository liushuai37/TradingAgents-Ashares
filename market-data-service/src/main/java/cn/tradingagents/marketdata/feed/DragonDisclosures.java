package cn.tradingagents.marketdata.feed;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

final class DragonDisclosures {
    static final String LIST = "top_list";
    static final String SEATS = "top_inst";
    private static final Set<String> NUMBERS = Set.of("close","pct_change","turnover_rate","l_buy","l_sell",
            "net_amount","amount","buy","sell","net_buy");

    static boolean supports(String dataset) { return LIST.equals(dataset) || SEATS.equals(dataset); }

    static List<Map<String,String>> normalize(FeedTask task, List<Map<String,String>> input) {
        var rows = new ArrayList<Map<String,String>>(input.size());
        var fields = List.of(FeedTask.FIELDS.get(task.api()).split(","));
        for (var row : input) {
            if (!row.keySet().containsAll(fields) || !task.scope().equals(row.get("ts_code"))
                    || !FeedTask.BASIC.format(task.from()).equals(row.get("trade_date")))
                throw new IllegalArgumentException("Incomplete or out-of-scope disclosure row");
            if (SEATS.equals(task.api()) && !("0".equals(row.get("side")) || "1".equals(row.get("side"))))
                throw new IllegalArgumentException("Unrecognized seat side");
            for (var field : NUMBERS) {
                if (row.get(field) != null) new BigDecimal(row.get(field));
            }
            rows.add(new TreeMap<>(row));
        }
        // Preserve multiplicity: several disclosed seats can share an anonymous label and amounts.
        var values = Comparator.nullsFirst(Comparator.<String>naturalOrder());
        rows.sort((left, right) -> {
            for (String field : fields) {
                int order = values.compare(left.get(field), right.get(field));
                if (order != 0) return order;
            }
            return 0;
        });
        return rows;
    }
}

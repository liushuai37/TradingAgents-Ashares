package cn.tradingagents.marketdata.query.bo;

import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;

import static cn.tradingagents.marketdata.query.QueryException.invalid;

/** Each BO consumes its own fields. An unconsumed field is an unsupported filter. */
final class QueryParameters {
    private final Map<String, String> remaining;

    QueryParameters(Map<String, String> params) {
        remaining = new HashMap<>(params);
    }

    String take(String key) {
        return remaining.remove(key);
    }

    List<String> stocks(boolean required) {
        return codes(take("symbols"), required, "(?:[0-9]{6}\\.(?:SH|SZ|BJ)|T[0-9]{6}\\.SH)");
    }

    List<String> indices(String key) {
        return codes(take(key), false, "[A-Z0-9]{1,20}\\.[A-Z]{2,6}");
    }

    private static List<String> codes(String input, boolean required, String pattern) {
        if (input == null && !required) return List.of();
        if (input == null || input.length() > 1200) throw invalid("Invalid symbols.");
        String[] values = input.split(",", -1);
        if (values.length > 100) throw invalid("At most 100 symbols are supported per request.");
        for (String value : values) {
            if (!value.matches(pattern)) throw invalid("Invalid symbol.");
        }
        var sorted = Arrays.stream(values).sorted().toList();
        if (new HashSet<>(sorted).size() != sorted.size()) throw invalid("Duplicate symbol.");
        return sorted;
    }

    LocalDate date(String key) {
        String value = take(key);
        if (value == null || !value.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}")) throw invalid("Invalid " + key);
        try {
            LocalDate date = LocalDate.parse(value);
            if (date.getYear() == 0) throw invalid("Invalid " + key);
            return date;
        } catch (DateTimeParseException e) {
            throw invalid("Invalid " + key);
        }
    }

    DateRange range() {
        return new DateRange(date("from"), date("to"));
    }

    PageRequest finishPage() {
        String cursor = take("cursor");
        String version = take("dataVersion");
        String size = take("pageSize");
        finish();
        try {
            return new PageRequest(cursor, version, size == null ? 500 : Integer.parseInt(size));
        } catch (NumberFormatException ex) {
            throw invalid("Invalid pageSize.");
        }
    }

    void finish() {
        if (!remaining.isEmpty()) throw invalid("Unsupported query parameter.");
    }
}

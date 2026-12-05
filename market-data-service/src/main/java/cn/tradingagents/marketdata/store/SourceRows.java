package cn.tradingagents.marketdata.store;

import java.math.BigDecimal;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.*;
import java.util.regex.Pattern;

final class SourceRows {
    static final ZoneId SHANGHAI = ZoneId.of("Asia/Shanghai");
    private static final Pattern STOCK_CODE=Pattern.compile("(?:[0-9]{6}\\.(?:SH|SZ|BJ)|T[0-9]{6}\\.SH)",Pattern.CASE_INSENSITIVE);
    private static final Map<String, String> FIELDS = Map.of(
        "daily", "ts_code trade_date open high low close pre_close vol amount ah_vol ah_amount",
        "stk_limit", "ts_code trade_date pre_close up_limit down_limit",
        "idx_mins", "ts_code trade_date trade_time minute_end_at open high low close vol amount",
        "adj_factor", "ts_code trade_date adj_factor",
        "trade_cal", "exchange cal_date is_open pretrade_date",
        "suspend_d", "ts_code trade_date suspend_type suspend_timing event_id",
        "stock_basic", "ts_code symbol name exchange list_status list_date delist_date",
        "minute", "ts_code trade_date trade_time time minute_end_at open high low close vol volume amount session_code freq"
    );

    // Wire names used by jsonb_to_recordset in the private staging table.
    record Row(String dataset, String symbol, String day, String row_key,
               boolean is_retracted, Map<String,String> canonical, Map<String,String> payload) {}

    static String dataset(String endpoint) {
        return switch (endpoint) {
            case "rt_min", "rt_min_daily", "stk_mins" -> "minute";
            case "rt_idx_min","rt_idx_min_daily" -> "idx_mins";
            case "daily", "adj_factor", "suspend_d", "trade_cal", "stock_basic","stk_limit","idx_mins" -> endpoint;
            default -> {
                if (!IndexFacts.FIELDS.containsKey(endpoint)) throw new IllegalArgumentException("Unsupported market endpoint: " + endpoint);
                yield endpoint;
            }
        };
    }

    static String symbol(String code) {
        if (code == null) throw new IllegalArgumentException("Missing ts_code");
        String symbol = code.trim();
        if (!STOCK_CODE.matcher(symbol).matches()) throw new IllegalArgumentException("Invalid stock code");
        return symbol.toUpperCase(Locale.ROOT);
    }

    static String exchange(String symbol) {
        return switch (symbol.substring(symbol.lastIndexOf('.')+1)) {
            case "SH" -> "SSE";
            case "SZ" -> "SZSE";
            case "BJ" -> "BSE";
            default -> throw new IllegalArgumentException("Unknown exchange");
        };
    }

    static LocalDate date(String day) {
        if (day == null) throw new IllegalArgumentException("Missing market date");
        return day.length() == 8 ? LocalDate.parse(day, DateTimeFormatter.BASIC_ISO_DATE) : LocalDate.parse(day);
    }

    static Row parse(String dataset, Map<String,String> input, Instant receivedAt) {
        String flag = input.getOrDefault("is_retracted","false");
        if (!"true".equals(flag) && !"false".equals(flag)) throw new IllegalArgumentException("Invalid retraction flag");
        boolean removed = Boolean.parseBoolean(flag);
        if (IndexFacts.FIELDS.containsKey(dataset)) return IndexFacts.parse(dataset,input,removed);
        Map<String,String> raw = projection(input,FIELDS.get(dataset));
        String code = dataset.equals("trade_cal") ? require(raw,"exchange") :
            dataset.equals("idx_mins") ? IndexFacts.code(raw.get("ts_code")) : symbol(raw.getOrDefault("ts_code",raw.get("symbol")));
        if (dataset.equals("trade_cal") && !Set.of("SSE","SZSE","BSE").contains(code))
            throw new IllegalArgumentException("Invalid calendar exchange");
        String key = "";
        LocalDate day;
        Map<String,String> value = new TreeMap<>();
        if (dataset.equals("minute") || dataset.equals("idx_mins")) {
            String timestamp = first(raw,"minute_end_at","trade_time","time").replace(' ','T');
            Instant close;
            try { close = OffsetDateTime.parse(timestamp).toInstant(); }
            catch (DateTimeParseException e) { close = LocalDateTime.parse(timestamp).atZone(SHANGHAI).toInstant(); }
            day = close.atZone(SHANGHAI).toLocalDate();
            if (close.isAfter(receivedAt) || close.getNano()!=0 || close.getEpochSecond()%60!=0 ||
                (raw.get("trade_date")!=null && !day.equals(date(raw.get("trade_date")))))
                throw new IllegalArgumentException("Invalid or unclosed minute");
            if (raw.get("freq")!=null && !Set.of("1MIN","1M","1").contains(raw.get("freq").toUpperCase(Locale.ROOT)))
                throw new IllegalArgumentException("Expected one-minute bars");
            key = close.toString();
        } else if (dataset.equals("stock_basic")) {
            // Listing revisions share one identity even when the supplier corrects its listing date.
            day = LocalDate.of(1970,1,1);
        } else {
            day = date(require(raw, dataset.equals("trade_cal") ? "cal_date" : "trade_date"));
        }
        if (dataset.equals("suspend_d")) {
            String type = require(raw,"suspend_type");
            if (!Set.of("S","R").contains(type)) throw new IllegalArgumentException("Invalid suspension type");
            String timing = Objects.toString(raw.get("suspend_timing"),"");
            String slot = raw.get("event_id")==null ? "timing:" + timing : "id:" + raw.get("event_id");
            key = type + ":" + slot;
            if (!removed) {
                value.put("suspend_timing",timing);
                raw.put("suspend_timing",timing);
            }
        }
        if (!removed) {
            switch (dataset) {
                case "daily", "minute", "idx_mins" -> {
                    if(raw.get("pre_close")!=null) value.put("pre_close",decimal(raw.get("pre_close"),true));
                    for (String column : List.of("open","high","low","close"))
                        value.put(column, decimal(require(raw,column),true));
                    BigDecimal lo=new BigDecimal(value.get("low")), hi=new BigDecimal(value.get("high"));
                    for (String column : List.of("open","close")) {
                        BigDecimal price=new BigDecimal(value.get(column));
                        if (lo.compareTo(price)>0 || hi.compareTo(price)<0) throw new IllegalArgumentException("Inconsistent OHLC");
                    }
                    for (String column : List.of("vol","amount","ah_vol","ah_amount")) {
                        String text=raw.get(column);
                        if (column.equals("vol") && text==null && dataset.equals("minute")) text=raw.get("volume");
                        if (text!=null && !text.isBlank()) value.put(column,decimal(text,false));
                    }
                    if (raw.get("session_code")!=null) value.put("session_code",raw.get("session_code"));
                }
                case "stk_limit" -> {
                    for(String name:List.of("pre_close","up_limit","down_limit"))
                        if(raw.get(name)!=null && !raw.get(name).isBlank()) value.put(name,decimal(raw.get(name),true));
                }
                case "adj_factor" -> value.put("adj_factor",decimal(require(raw,"adj_factor"),true));
                case "trade_cal" -> {
                    String open=require(raw,"is_open");
                    if (!open.equals("0") && !open.equals("1")) throw new IllegalArgumentException("Invalid is_open");
                    value.put("is_open",open);
                    if (raw.get("pretrade_date")!=null && !raw.get("pretrade_date").isBlank())
                        value.put("pretrade_date",date(raw.get("pretrade_date")).toString());
                }
                case "stock_basic" -> {
                    String exchange=exchange(code);
                    if (raw.get("exchange")!=null && !exchange.equals(raw.get("exchange")))
                        throw new IllegalArgumentException("Stock code and listing exchange disagree");
                    value.put("exchange",exchange);
                    for (String field : List.of("name","list_status")) if (raw.get(field)!=null) value.put(field,raw.get(field));
                    for (String field : List.of("list_date","delist_date")) if (raw.get(field)!=null && !raw.get(field).isBlank())
                        value.put(field,date(raw.get(field)).toString());
                }
            }
        }
        return new Row(dataset,code,day.toString(),key,removed,value,raw);
    }

    static String decimal(String text, boolean positive) {
        BigDecimal value = new BigDecimal(text);
        if (value.precision()>48 || Math.abs((long)value.scale())>36 || value.signum()<0 || (positive && value.signum()==0))
            throw new IllegalArgumentException("Invalid market decimal");
        return value.stripTrailingZeros().toPlainString();
    }

    static Map<String,String> projection(Map<String,String> input,String fields) {
        // Feed adapters supply a LinkedHashMap in the order of the provider's field array.
        Set<String> allowed=Set.of(fields.split(" "));
        Map<String,String> ordered=new LinkedHashMap<>();
        input.forEach((field,value)->{ if(allowed.contains(field)) ordered.put(field,value); });
        return ordered;
    }

    private static String require(Map<String,String> row,String column) {
        return first(row,column);
    }

    private static String first(Map<String,String> row,String... names) {
        for (String name:names) {
            String value=row.get(name);
            if (value!=null && !value.isBlank()) return value;
        }
        throw new IllegalArgumentException("Missing required source field " + names[0]);
    }

    private SourceRows() {}
}

package cn.tradingagents.marketdata.feed;

import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;

record FeedTask(String source,String api,String scope,LocalDate from,LocalDate to,
                String slot,String round,int priority) {
    static final ZoneId SHANGHAI = ZoneId.of("Asia/Shanghai");
    static final java.util.regex.Pattern STOCK=java.util.regex.Pattern.compile("(?:[0-9]{6}\\.(?:SH|SZ|BJ)|T[0-9]{6}\\.SH)");
    static final DateTimeFormatter BASIC = DateTimeFormatter.BASIC_ISO_DATE;
    static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss",Locale.ROOT);
    static final String INDEX_BAR="ts_code,trade_date,open,high,low,close,vol,amount";
    static final Map<String,String> FIELDS = Map.ofEntries(
            Map.entry(CompanyAnnouncements.API,"ann_date,ts_code,name,title,url,rec_time"),
            Map.entry("top_list","trade_date,ts_code,reason,close,pct_change,turnover_rate,l_buy,l_sell,net_amount,amount"),
            Map.entry("top_inst","trade_date,ts_code,exalter,side,reason,buy,sell,net_buy"),
            Map.entry("fina_audit","ts_code,ann_date,end_date,audit_result,audit_fees,audit_agency"),
            Map.entry("stock_basic","ts_code,name,exchange,list_status,list_date,delist_date"),
            Map.entry("daily","ts_code,trade_date,open,high,low,close,pre_close,vol,amount,ah_vol,ah_amount"),
            Map.entry("stk_limit","ts_code,trade_date,pre_close,up_limit,down_limit"),
            Map.entry("idx_mins","ts_code,trade_time,open,high,low,close,vol,amount"),
            Map.entry("rt_idx_min","ts_code,time,open,high,low,close,vol,amount"),
            Map.entry("rt_idx_min_daily","ts_code,time,open,high,low,close,vol,amount"),
            Map.entry("trade_cal","exchange,cal_date,is_open,pretrade_date"),
            Map.entry("adj_factor","ts_code,trade_date,adj_factor"),
            Map.entry("suspend_d","ts_code,trade_date,suspend_type,suspend_timing"),
            Map.entry("rt_min","ts_code,time,open,high,low,close,vol,amount"),
            Map.entry("rt_min_daily","ts_code,time,open,high,low,close,vol,amount"),
            Map.entry("stk_mins","ts_code,trade_time,open,high,low,close,vol,amount"),
            Map.entry("index_basic","ts_code,name,market,publisher,category,list_date,base_date"),
            Map.entry("index_daily",INDEX_BAR),Map.entry("sw_daily",INDEX_BAR+",pct_change"),
            Map.entry("index_classify","index_code,industry_name,industry_code,level,is_pub,src"),
            Map.entry("index_member_all","ts_code,l1_code,l1_name,l2_code,l3_code,in_date,out_date,is_new"));
    String key() {
        return String.join("|",source,api,scope,from.toString(),to.toString(),slot,round);
    }
    boolean minutes(){return api.startsWith("rt_min") || api.equals("stk_mins");}
    boolean indexMinutes(){return api.equals("idx_mins") || api.startsWith("rt_idx_min");}
    Map<String,String> params(String label) {
        var p=new LinkedHashMap<String,String>();
        if (marketClose()) return Map.of("trade_date", BASIC.format(from));
        if (DragonDisclosures.supports(api)) return Map.of("ts_code",scope,"trade_date",BASIC.format(from));
        if (api.equals("index_classify"))return Map.of("level","L1","src",scope);
        if (api.equals("index_member_all"))return Map.of("ts_code",scope,"is_new",slot);
        if (api.equals("index_basic")) {
            String market=scope.endsWith(".SZ")?"SZSE":scope.endsWith(".BJ")?"BSE":scope.endsWith(".CSI")?"CSI":"SSE";
            return Map.of("ts_code",scope,"market",market);
        }
        if (api.equals("stock_basic")) {
            String[] part=scope.split(":");p.put("exchange",part[0]);p.put("list_status",part[1]);return p;
        }
        if (api.equals("trade_cal")) p.put("exchange",scope);
        else p.put("ts_code",scope);
        if (minutes() || indexMinutes()) {
            boolean historical=api.equals("stk_mins") || api.equals("idx_mins");
            p.put("freq",historical?"1min":"1MIN");
            if (historical) {
                int shift=label.equals("start") ? -1 : 0;
                // Request both interval edges; normalized minute ends are filtered below.
                p.put("start_date",TIME.format(from.atTime(9,0).plusMinutes(shift)));
                p.put("end_date",TIME.format(to.atTime(16,0)));
            }
        } else {p.put("start_date",BASIC.format(from));p.put("end_date",BASIC.format(to));}
        return p;
    }
    int rowCap() {
        return switch(api){case "stk_limit" -> 5800; case "top_list","top_inst" -> 10000; case "fina_audit" -> 100; case "rt_min","rt_idx_min","rt_idx_min_daily" -> 1000; case "stk_mins","idx_mins","index_basic" -> 8000;
            case "index_member_all",CompanyAnnouncements.API -> 2000; case "sw_daily" -> 4000; case "suspend_d" -> 5000; default -> 6000;};
    }
    boolean marketClose() {
        return MarketCloseRequests.SCOPE.equals(scope) && MarketCloseRequests.DATASETS.contains(api);
    }
    List<FeedTask> split() {
        // Disclosure receipts certify one complete upstream response.
        if (DisclosureReceipts.supports(api)) return List.of();
        if (scope.contains(",")) {
            var ids=scope.split(",");int n=ids.length/2;
            return List.of(with(String.join(",",Arrays.copyOfRange(ids,0,n)),from,to),
                    with(String.join(",",Arrays.copyOfRange(ids,n,ids.length)),from,to));
        }
        if (from.isBefore(to) && !api.equals("stock_basic")) {
            LocalDate mid=from.plusDays((to.toEpochDay()-from.toEpochDay())/2);
            return List.of(with(scope,from,mid),with(scope,mid.plusDays(1),to));
        }
        return List.of();
    }
    private FeedTask with(String s, LocalDate a,LocalDate b) {
        return new FeedTask(source,api,s,a,b,slot,round,priority);
    }
    static String exchange(String symbol){
        return switch(symbol.substring(symbol.length()-2)) {case "SH" -> "SSE";case "SZ" -> "SZSE";case "BJ" -> "BSE";default->throw new IllegalArgumentException("unknown exchange");};
    }
    List<Map<String,String>> normalize(List<Map<String,String>> input,String label,LocalDateTime observed) {
        if (marketClose()) {
            MarketCloseRequests.validate(this,input);
            return input;
        }
        if (api.equals(CompanyAnnouncements.API)) return CompanyAnnouncements.normalize(this, input);
        if (DragonDisclosures.supports(api)) return DragonDisclosures.normalize(this, input);
        if (api.equals("fina_audit")) return AuditDisclosures.normalize(this, input);
        var permitted=Set.of(scope.split(","));
        var rows=new ArrayList<Map<String,String>>();
        var ids=new HashSet<String>();
        for(var raw:input){
            var row=new LinkedHashMap<>(raw);
            String symbol=row.get("ts_code"), day;
            if(api.equals("index_classify")){
                if (!"L1".equals(row.get("level")) || row.get("index_code")==null) throw new IllegalArgumentException("wrong class");
                // The request fixes the edition; preserve the response's src separately when supplied.
                row.put("classification_version",scope);
                day=row.get("index_code");
            }else if(api.equals("index_basic")){
                if(!scope.equals(symbol))throw new IllegalArgumentException("wrong index");
                day=symbol;
            }else if(api.equals("index_member_all")){
                if(!scope.equals(symbol)||!slot.equals(row.get("is_new"))||row.get("in_date")==null||row.get("l1_code")==null)
                    throw new IllegalArgumentException("wrong member scope");
                day=symbol+"|"+row.get("l1_code")+"|"+row.get("in_date")+"|"+row.get("l3_code");
            }else if (api.equals("stock_basic")) {
                String[] s=scope.split(":");
                if (symbol==null || !STOCK.matcher(symbol).matches() || !s[0].equals(row.get("exchange")) ||
                        !s[0].equals(exchange(symbol)) || !s[1].equals(row.get("list_status")))
                    throw new IllegalArgumentException("unexpected directory row");
                day=symbol;
            } else if(api.equals("trade_cal")) {
                if (!scope.equals(row.get("exchange"))) throw new IllegalArgumentException("unexpected calendar exchange");
                day=requireDate(row.get("cal_date")).toString();
            } else {
                if(!permitted.contains(symbol)) throw new IllegalArgumentException("unexpected stock in response");
                if(minutes() || indexMinutes()){
                    if (label.equals("unverified")) throw new IllegalArgumentException("minute label not verified");
                    String value=row.get(api.equals("stk_mins")||api.equals("idx_mins")?"trade_time":"time");
                    LocalDateTime end=LocalDateTime.parse(value.replace(' ','T')).plusMinutes(label.equals("start")?1:0);
                    if(end.getSecond()!=0 || end.getNano()!=0)throw new IllegalArgumentException("unaligned minute");
                    if (end.toLocalDate().isBefore(from) || end.toLocalDate().isAfter(to) || end.isAfter(observed))continue;
                    String[] bounds=slot.split("/");
                    LocalTime lower=LocalTime.parse(bounds[0]), upper=LocalTime.parse(bounds[bounds.length-1]);
                    if (end.toLocalTime().isBefore(lower)||end.toLocalTime().isAfter(upper))continue;
                    if (!isTradingMinute(end.toLocalTime()))continue;
                    row.put("minute_end_at",end.atZone(SHANGHAI).toOffsetDateTime().toString());
                    day=symbol+end;
                }else{
                    day=symbol+requireDate(row.get("trade_date"));
                    if(api.equals("suspend_d")) day+="|"+row.get("suspend_type")+"|"+row.get("suspend_timing");
                }
            }
            if(!ids.add(day))throw new IllegalArgumentException("duplicate source key");
            rows.add(row);
        }
        return rows;
    }
    private LocalDate requireDate(String str) {
        LocalDate d=LocalDate.parse(str,BASIC);
        if(d.isBefore(from)||d.isAfter(to))throw new IllegalArgumentException("unexpected source date");
        return d;
    }
    static boolean isTradingMinute(LocalTime t){
        return t.isAfter(LocalTime.of(9,30))&&!t.isAfter(LocalTime.of(11,30)) ||
                t.isAfter(LocalTime.of(13,0))&&!t.isAfter(LocalTime.of(15,0));
    }
}

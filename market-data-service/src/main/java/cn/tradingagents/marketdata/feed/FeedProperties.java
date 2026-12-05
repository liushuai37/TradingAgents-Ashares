package cn.tradingagents.marketdata.feed;

import java.net.URI;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

@ConfigurationProperties("market.feed")
public record FeedProperties(
        @DefaultValue("false") boolean enabled,
        @DefaultValue("tushare-pro") String source,
        @DefaultValue("https://api.tushare.pro") URI endpoint,
        @DefaultValue("false") boolean allowLocalMock,
        @DefaultValue("4") int parallelism,
        @DefaultValue("6") int maxAttempts,
        @DefaultValue("2097152") int maxResponseBytes,
        @DefaultValue("3") int historyYears,
        LocalDate historyStart,
        @DefaultValue("601398.SH") List<String> symbols,
        @DefaultValue("unverified") String minuteLabel,
        Map<String, Account> accounts,
        @DefaultValue({"000001.SH","399001.SZ","399006.SZ","000300.SH","000688.SH","899050.BJ","000905.SH"}) List<String> benchmarkSymbols,
        Map<String,String> minuteLabels) {

    String labelFor(String api){return minuteLabels.getOrDefault(api,minuteLabel);}

    public record Account(
            String tokenRef, URI endpoint, @DefaultValue("default") String quotaGroup,
            @DefaultValue({"daily","adj_factor","trade_cal","suspend_d","stock_basic"}) Set<String> apis,
            @DefaultValue("1") int parallelism,
            @DefaultValue("30") int perMinute, @DefaultValue("10000") int perDay,
            @DefaultValue("30") int groupPerMinute, @DefaultValue("10000") int groupPerDay,
            Map<String,Integer> apiPerMinute) {
        public Account {
            if (tokenRef == null || !tokenRef.matches("[A-Z][A-Z0-9_]{0,100}"))
                throw new IllegalArgumentException("feed token-ref must name an environment variable");
            if (quotaGroup == null || !quotaGroup.matches("[a-zA-Z0-9_.-]{1,64}") ||
                    parallelism < 1 || perMinute < 1 || perDay < 1 || groupPerMinute < 1 || groupPerDay < 1)
                throw new IllegalArgumentException("invalid feed account limits");
            apis = Set.copyOf(apis);
            apiPerMinute = apiPerMinute == null ? Map.of() : Map.copyOf(apiPerMinute);
            if (!FeedTask.FIELDS.keySet().containsAll(apis) ||
                    !apis.containsAll(apiPerMinute.keySet()) || apiPerMinute.values().stream().anyMatch(v -> v < 1))
                throw new IllegalArgumentException("invalid feed api policy");
        }
    }

    public FeedProperties {
        if (source == null || !source.matches("[a-zA-Z0-9_.-]{1,80}") || historyYears < 1 ||
                parallelism < 1 || parallelism > 64 || maxAttempts < 1 || maxResponseBytes < 1024 ||
                !Set.of("start","end","unverified").contains(minuteLabel))
            throw new IllegalArgumentException("invalid market.feed configuration");
        accounts = accounts == null ? Map.of() : Map.copyOf(accounts);
        minuteLabels = minuteLabels==null ? Map.of() : Map.copyOf(minuteLabels);
        if(!Set.of("rt_min","rt_min_daily","stk_mins","idx_mins","rt_idx_min","rt_idx_min_daily").containsAll(minuteLabels.keySet())
                ||minuteLabels.values().stream().anyMatch(v->!Set.of("start","end","unverified").contains(v)))
            throw new IllegalArgumentException("invalid minute label override");
        symbols = List.copyOf(symbols);
        benchmarkSymbols = List.copyOf(benchmarkSymbols);
        if (benchmarkSymbols.stream().anyMatch(s -> !s.matches("[0-9]{6}\\.(SH|SZ|BJ|CSI)")))
            throw new IllegalArgumentException("invalid benchmark symbol");
        if (symbols.stream().anyMatch(s -> !s.equals("*")&&!FeedTask.STOCK.matcher(s).matches()) ||
                symbols.contains("*") && symbols.size()!=1)
            throw new IllegalArgumentException("feed symbols must be qualified stocks or *");
        if (endpoint == null || endpoint.getHost() == null || endpoint.getUserInfo()!=null ||
                endpoint.getQuery()!=null || endpoint.getFragment()!=null ||
                !("https".equals(endpoint.getScheme()) || ("http".equals(endpoint.getScheme()) && allowLocalMock &&
                        Set.of("127.0.0.1","[::1]").contains(endpoint.getHost()))))
            throw new IllegalArgumentException("feed requires a configured HTTPS endpoint or explicit numeric loopback mock");
        var groups = new java.util.HashMap<String,List<Integer>>();
        var refs = new java.util.HashSet<String>();
        for (var entry : accounts.entrySet()) {
            var a=entry.getValue();
            if (!entry.getKey().matches("[a-zA-Z0-9_.-]{1,64}") || !refs.add(a.tokenRef()) ||
                    a.endpoint()!=null && !a.endpoint().equals(endpoint))
                throw new IllegalArgumentException("feed accounts must have distinct credential references and bind to the same configured source endpoint");
            var limit=List.of(a.groupPerMinute(),a.groupPerDay());
            var existing=groups.putIfAbsent(a.quotaGroup(),limit);
            if (existing!=null && !existing.equals(limit))
                throw new IllegalArgumentException("inconsistent limits for shared feed quota group");
        }
    }
}

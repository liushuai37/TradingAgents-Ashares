package cn.tradingagents.marketdata.store;

import java.time.LocalDate;
import java.math.BigDecimal;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;

final class IndexFacts {
    static final Map<String,String> FIELDS=Map.of(
        "index_basic","ts_code name market publisher category list_date base_date",
        "index_classify","index_code industry_name level industry_code is_pub src classification_version",
        "index_daily","ts_code trade_date open high low close vol amount",
        "sw_daily","ts_code trade_date open high low close vol amount pct_change",
        "index_member_all","ts_code l1_code l1_name l2_code l2_name l3_code l3_name in_date out_date is_new"
    );
    static String code(String raw) {
        if(raw==null) throw new IllegalArgumentException("Missing index code");
        String id=raw.strip().toUpperCase(Locale.ROOT);
        if(!id.matches("[A-Z0-9]{1,20}\\.[A-Z]{2,6}")) throw new IllegalArgumentException("Invalid index code");
        return id;
    }
    static SourceRows.Row parse(String dataset,Map<String,String> input,boolean removed) {
        Map<String,String> raw=SourceRows.projection(input,FIELDS.get(dataset));
        boolean membership=dataset.equals("index_member_all");
        boolean catalog=dataset.equals("index_basic") || dataset.equals("index_classify");
        String symbol=membership ? SourceRows.symbol(raw.get("ts_code")) : code(raw.get(dataset.equals("index_classify")?"index_code":"ts_code"));
        LocalDate day=catalog ? LocalDate.of(1970,1,1) : SourceRows.date(raw.get(membership?"in_date":"trade_date"));
        String key=membership ? code(raw.get("l1_code")) : "";
        Map<String,String> semantic=new TreeMap<>();
        if(!removed) {
            if(catalog || membership) {
                semantic.putAll(raw);
                semantic.values().removeIf(Objects::isNull);
                if(dataset.equals("index_classify") && (!"L1".equalsIgnoreCase(raw.get("level"))
                        || raw.get("src")!=null && !Set.of("SW2021","SW","").contains(raw.get("src").toUpperCase(Locale.ROOT))
                        || raw.get("classification_version")!=null && !"SW2021".equalsIgnoreCase(raw.get("classification_version"))))
                    throw new IllegalArgumentException("Expected SW2021 level-one classification");
                if(membership && raw.get("out_date")!=null && !raw.get("out_date").isBlank()) {
                    LocalDate end=SourceRows.date(raw.get("out_date"));
                    if(end.isBefore(day)) throw new IllegalArgumentException("Inverted industry membership");
                    semantic.put("out_date",end.toString());
                } else semantic.remove("out_date");
            } else {
                for(String f:List.of("open","high","low","close","vol","amount")) {
                    String text=raw.get(f);
                    boolean price=Set.of("open","high","low","close").contains(f);
                    if(text==null || text.isBlank()) {
                        if(price) throw new IllegalArgumentException("Missing index OHLC");
                    } else semantic.put(f,SourceRows.decimal(text,price));
                }
                String pct=raw.get("pct_change");
                if(pct!=null && !pct.isBlank()) {
                    BigDecimal value=new BigDecimal(pct);
                    if(value.precision()>48 || Math.abs((long)value.scale())>36 || value.compareTo(BigDecimal.valueOf(-100))<0)
                        throw new IllegalArgumentException("Invalid industry percentage change");
                    semantic.put("pct_change",value.stripTrailingZeros().toPlainString());
                }
            }
        }
        return new SourceRows.Row(dataset,symbol,day.toString(),key,removed,semantic,raw);
    }

    static void write(JdbcTemplate db,String dataset,long release,long batch) {
        if(dataset.equals("index_basic") || dataset.equals("index_classify")) {
            db.update("""
                INSERT INTO md.index_catalog_rev(kind,index_code,release_id,batch_id,name,exchange,industry_code,is_retracted,payload)
                SELECT ?,symbol,?,?,coalesce(canonical->>'name',canonical->>'industry_name'),
                       coalesce(canonical->>'market',split_part(symbol,'.',2)),canonical->>'industry_code',is_retracted,payload
                FROM pg_temp.md_incoming
                """,dataset.equals("index_basic")?"broad":"sw_l1",release,batch);
        } else if(dataset.equals("index_member_all")) {
            db.update("""
                INSERT INTO md.industry_member_rev(classification_version,index_code,instrument_id,effective_from,effective_to,
                    release_id,batch_id,is_retracted,payload)
                SELECT 'tushare-index_member_all',row_key,ins.instrument_id,i.trade_date,(canonical->>'out_date')::date,
                        ?,?,is_retracted,payload FROM pg_temp.md_incoming i JOIN md.instrument ins USING(symbol)
                """,release,batch);
        } else {
            boolean broad=dataset.equals("index_daily");
            db.update("""
                INSERT INTO md.index_daily_rev(kind,index_code,trade_date,release_id,batch_id,open_px,high_px,low_px,close_px,
                    source_volume,source_amount,volume_unit,amount_unit,source_pct_change,is_retracted)
                SELECT ?,symbol,trade_date,?,?,(canonical->>'open')::numeric,(canonical->>'high')::numeric,
                    (canonical->>'low')::numeric,(canonical->>'close')::numeric,(canonical->>'vol')::numeric,
                    (canonical->>'amount')::numeric,?,?,(canonical->>'pct_change')::numeric,is_retracted FROM pg_temp.md_incoming
                """,broad?"broad":"sw_l1",release,batch,broad?"lot":"10000_shares",broad?"1000_CNY":"10000_CNY");
        }
    }

    private IndexFacts() {}
}

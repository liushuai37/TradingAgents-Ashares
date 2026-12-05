package cn.tradingagents.marketdata.feed;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.math.BigDecimal;
import java.time.*;
import java.util.*;

final class MinuteRecovery {
    private final FeedQueue q;
    private final ObjectMapper mapper;
    MinuteRecovery(FeedQueue q,ObjectMapper mapper){this.q=q;this.mapper=mapper;}

    private static void symbol(String value){
        if(value==null||!FeedTask.STOCK.matcher(value).matches())throw new IllegalArgumentException("invalid stock symbol");
    }
    private String unavailable(){
        if(!q.config.enabled())return "feed_disabled";
        if(q.config.labelFor("stk_mins").equals("unverified"))return "minute_label_unverified";
        if(q.enabled.stream().noneMatch(a->q.config.accounts().get(a).apis().contains("stk_mins")))
            return "no_authorized_account";
        return null;
    }
    Map<String,Object> request(String symbol,LocalDate from,LocalDate to,LocalDateTime now){
        symbol(symbol);
        if(from==null||to==null||from.isAfter(to)||to.toEpochDay()-from.toEpochDay()>30 ||
                to.atTime(15,0).isAfter(now))throw new IllegalArgumentException("request 1 to 31 closed calendar days");
        String unavailable=unavailable();
        if(unavailable!=null)return Map.of("state","unavailable","reason",unavailable);
        return q.tx.execute(tx->{
            var days=new TreeMap<String,String>();
            for(var day=from;!day.isAfter(to);day=day.plusDays(1)){
                String status;
                var cal=q.db.queryForList("""
                    select case when is_retracted then null else is_open end from md.calendar_rev where exchange=? and trade_date=?
                    order by release_id desc limit 1
                    """,Boolean.class,FeedTask.exchange(symbol),day);
                if(day.isBefore(LocalDate.of(2010,1,1)))status="source_range_unavailable";
                else if(!cal.isEmpty()&&Boolean.FALSE.equals(cal.get(0)))status="closed";
                else if((cal.isEmpty()||cal.get(0)==null) &&
                        q.enabled.stream().noneMatch(a->q.config.accounts().get(a).apis().contains("trade_cal")))status="calendar_unavailable";
                else{
                    if(cal.isEmpty()||cal.get(0)==null)
                        q.add(new FeedTask(q.config.source(),"trade_cal",FeedTask.exchange(symbol),day,day,"","recovery",7));
                    // Serialize requests for a given symbol/day; a valid packet or in-flight request is reusable.
                    q.db.queryForList("select pg_advisory_xact_lock(hashtextextended(?,2113))",q.config.source()+symbol+day);
                    var previous=q.db.queryForList("""
                        select attempt_id from md.feed_minute_recovery where source=? and symbol=? and trade_date=?
                        and expires_at>now() and payload is not null order by attempt_id desc limit 1
                        """,Long.class,q.config.source(),symbol,day);
                    if(!previous.isEmpty())status="available";
                    else{
                        var jobs=q.db.queryForList("""
                            select state from md.feed_job where source=? and api='stk_mins' and scope=? and from_day=?
                            and slot='09:31/15:00' and state in ('ready','running','blocked') limit 1
                            """,String.class,q.config.source(),symbol,day);
                        if(jobs.isEmpty()){
                            q.add(new FeedTask(q.config.source(),"stk_mins",symbol,day,day,"09:31/15:00",
                                    "recovery-"+UUID.randomUUID(),30));
                        }
                        status="queued";
                    }
                }
                days.put(day.toString(),status);
            }
            return Map.of("state",days.containsValue("queued")?"queued":"resolved","source",q.config.source(),"days",days);
        });
    }
    void save(FeedQueue.Lease lease,List<Map<String,String>> rows){
        var task=lease.task();
        for(var row:rows){
            BigDecimal low=decimal(row,"low"),high=decimal(row,"high"),open=decimal(row,"open"),close=decimal(row,"close");
            if(low.min(open).min(close).compareTo(low)!=0 || high.max(open).max(close).compareTo(high)!=0 ||
               low.signum()<0 || decimal(row,"vol").signum()<0||decimal(row,"amount").signum()<0)
                throw new IllegalArgumentException("invalid historical minute");
        }
        rows=new ArrayList<>(rows);
        rows.sort(Comparator.comparing(r->r.get("minute_end_at")));
        try{
            String json=mapper.writeValueAsString(rows);
            q.db.update("""
                insert into md.feed_minute_recovery(attempt_id,source,symbol,trade_date,minute_label,digest,row_count,payload,receipt_slots)
                select attempt_id,?,?,?,?,encode(sha256(convert_to(?,'UTF8')),'hex'),?,?,md.recovery_minute_slots(?) from md.feed_attempt
                where job_key=? and generation=?
                """,task.source(),task.scope(),task.from(),q.config.labelFor("stk_mins"),json,rows.size(),json,json,task.key(),lease.generation());
        }catch(JsonProcessingException e){throw new IllegalArgumentException("invalid minute projection",e);}
    }
    private static BigDecimal decimal(Map<String,String> row,String key){
        String value=row.get(key);
        if(value==null)throw new IllegalArgumentException("missing minute field");
        return new BigDecimal(value);
    }
    Map<String,Object> read(String symbol,LocalDate day){
        symbol(symbol);
        if(day==null)throw new IllegalArgumentException("tradeDate required");
        var packets=q.db.query("""
            select p.attempt_id,p.acquired_at,p.expires_at,p.digest,p.minute_label,p.row_count,
            case when p.expires_at>now() then p.payload end from md.feed_minute_recovery p
            join md.feed_attempt a on a.attempt_id=p.attempt_id join md.feed_job j using(job_key)
            where p.source=? and p.symbol=? and p.trade_date=? and j.slot='09:31/15:00'
            order by p.attempt_id desc limit 1
            """,(r,i)->{
                String json=r.getString(7);int count=r.getInt(6);
                Map<String,Object> value=new LinkedHashMap<>();
                value.put("state",json==null?"expired":count==0?"empty":count==240?"ready":"partial");
                value.put("version",r.getLong(1));value.put("source",q.config.source());value.put("api","stk_mins");
                value.put("symbol",symbol);value.put("tradeDate",day.toString());
                value.put("acquiredAt",r.getTimestamp(2).toInstant().toString());
                value.put("expiresAt",r.getTimestamp(3).toInstant().toString());
                value.put("sha256",r.getString(4));value.put("minuteLabel",r.getString(5));value.put("count",count);
                try {if(json!=null){
                    var rows=mapper.readTree(json);
                    value.put("rows",rows);
                    if(count<240){
                        var missing=new TreeSet<String>();
                        for(var t=LocalTime.of(9,31);!t.isAfter(LocalTime.of(15,0));t=t.plusMinutes(1))
                            if(FeedTask.isTradingMinute(t))missing.add(t.toString());
                        rows.forEach(row->missing.remove(OffsetDateTime.parse(row.required("minute_end_at").asText())
                                .atZoneSameInstant(FeedTask.SHANGHAI).toLocalTime().toString()));
                        value.put("missingMinutes",missing);
                        value.put("gapReason","no_row_in_source_response");
                    }
                }}
                catch(JsonProcessingException e){throw new IllegalStateException("unreadable recovery packet",e);}
                return value;
            },q.config.source(),symbol,day);
        if(!packets.isEmpty()&&!packets.get(0).get("state").equals("expired"))return packets.get(0);
        var jobs=q.db.query("""
            select state,reason from md.feed_job where source=? and api='stk_mins' and scope=? and from_day=?
            and slot='09:31/15:00' and state<>'done' order by due_at desc limit 1
            """,(r,i)->Map.<String,Object>of("state",switch(r.getString(1)){
                case "ready"->"queued";case "running"->"running";case "blocked"->"blocked";default->"failed";},
                "reason",Objects.toString(r.getString(2),"pending")),q.config.source(),symbol,day);
        if(!jobs.isEmpty())return jobs.get(0);
        if(!packets.isEmpty())return packets.get(0);
        if(Boolean.TRUE.equals(q.db.queryForObject("""
            select exists(select from md.feed_job where source=? and api='stk_mins' and scope=? and from_day=?
            and state='done' and reason='market_closed')
            """,Boolean.class,q.config.source(),symbol,day)))return Map.of("state","closed");
        String unavailable=unavailable();
        return unavailable==null?Map.of("state","not_requested"):Map.of("state","unavailable","reason",unavailable);
    }
}

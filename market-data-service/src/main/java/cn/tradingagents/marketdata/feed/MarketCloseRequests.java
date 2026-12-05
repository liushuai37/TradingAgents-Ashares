package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.query.bo.MarketCloseQuery;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;

final class MarketCloseRequests {
    static final String SCOPE = "A_SHARES";
    static final Set<String> DATASETS = MarketCloseQuery.DATASETS;
    private static final DateTimeFormatter HOUR = DateTimeFormatter.ofPattern("uuuuMMdd'T'HH",Locale.ROOT).withZone(ZoneOffset.UTC);
    private final FeedQueue queue;
    private final ObjectMapper mapper;

    MarketCloseRequests(FeedQueue queue,ObjectMapper mapper) { this.queue=queue; this.mapper=mapper; }

    static void validate(FeedTask t, List<Map<String,String>> rows) {
        var keys=new HashSet<List<String>>();
        for(var row:rows) {
            String symbol=row.get("ts_code");
            if(symbol==null || !FeedTask.STOCK.matcher(symbol).matches() || !t.from().format(FeedTask.BASIC).equals(row.get("trade_date")))
                throw new IllegalArgumentException("Unexpected close market scope");
            var key=List.of(symbol);
            if(t.api().equals("suspend_d")) {
                String type=row.get("suspend_type");
                if(!"S".equals(type) && !"R".equals(type)) throw new IllegalArgumentException("Invalid suspension type");
                key=List.of(symbol,type,Objects.toString(row.get("suspend_timing"),""));
            }
            if(!keys.add(key)) throw new IllegalArgumentException("Duplicate close market row");
        }
    }
    Map<String,Object> submit(String dataset,LocalDate date,Instant now) {
        return submit(dataset,date,now,null);
    }
    Map<String,Object> submit(String dataset,LocalDate date,Instant now,String retryOf) {
        var close=date.atTime(FeedPlanner.DAILY_CUTOFF).atZone(FeedTask.SHANGHAI).toInstant();
        if (close.isAfter(now)) throw new IllegalArgumentException("Session has not closed");
        String id="close-"+HOUR.format(now);
        String unavailable=unavailable(dataset);
        if(unavailable!=null) return retryOf==null ? read(dataset,date,id) :
                Map.of("state","unavailable","reason",unavailable,"source",queue.config.source(),
                        "dataset",dataset,"date",date.toString(),"retryOf",retryOf);
        return queue.tx.execute(status->{
            lockDate(queue,dataset,date);
            if(retryOf!=null) {
                var parent=read(dataset,date,retryOf);
                if(!"failed".equals(parent.get("state")) || !"transient".equals(parent.get("reason")))
                    throw new IllegalArgumentException("Only a failed transient request in this scope can be retried");
                int split=retryOf.indexOf("-r");
                int sequence=split<0 ? 1 : Integer.parseInt(retryOf.substring(split+2))+1;
                if(sequence>99) throw new IllegalArgumentException("Retry sequence exhausted");
                String retry=(split<0 ? retryOf : retryOf.substring(0,split))+"-r"+String.format(Locale.ROOT,"%02d",sequence);
                queue.add(new FeedTask(queue.config.source(),dataset,SCOPE,date,date,"",retry,10));
                return read(dataset,date,retry);
            }
            // Share the planner's pending retrieval if the operator arrives during the same market close.
            String scheduled=scheduledRound(date);
            String selected=Boolean.TRUE.equals(queue.db.queryForObject("""
                select exists(select from md.feed_job where source=? and api=? and scope=? and from_day=? and to_day=?
                    and round=? and state in ('ready','running','blocked'))
                """,Boolean.class,queue.config.source(),dataset,SCOPE,date,date,scheduled)) ? scheduled : id;
            queue.add(new FeedTask(queue.config.source(),dataset,SCOPE,date,date,"",selected,10));
            return read(dataset,date,selected);
        });
    }
    private static String scheduledRound(LocalDate date) {
        return "close-"+HOUR.format(date.atTime(FeedPlanner.DAILY_CUTOFF).atZone(FeedTask.SHANGHAI));
    }
    private static void lockDate(FeedQueue q,String dataset,LocalDate day) {
        q.db.queryForList("select pg_advisory_xact_lock(hashtextextended(?,907401119))",
                q.config.source()+"|"+dataset+"|"+day);
    }
    static void plan(FeedQueue q,String dataset,LocalDate day) {
        lockDate(q,dataset,day);
        boolean alreadyRequested=Boolean.TRUE.equals(q.db.queryForObject("""
            select exists(select from md.feed_job where source=? and api=? and scope=? and from_day=? and to_day=?
                          and state in ('ready','running','blocked','done'))
            """,Boolean.class,q.config.source(),dataset,SCOPE,day,day));
        if(!alreadyRequested) q.add(new FeedTask(q.config.source(),dataset,SCOPE,day,day,"",scheduledRound(day),10));
    }
    private String unavailable(String dataset) {
        if(!queue.config.enabled()) return "feed_disabled";
        return queue.enabled.stream().anyMatch(a->queue.config.accounts().get(a).apis().contains(dataset)) ? null : "no_authorized_account";
    }
    Map<String,Object> read(String dataset,LocalDate date,String id) {
        Map<String,Object> result=new LinkedHashMap<>();
        result.put("date",date.toString()); result.put("source",queue.config.source()); result.put("dataset",dataset);
        var found=queue.db.queryForList("""
            select j.round,j.state,j.reason,a.failure_stage,a.failure_detail,r.available_at,r.epoch,r.release_id,r.digest,r.received_rows,
                   r.included_rows,r.excluded_rows,r.catalog_count,r.venue_counts::text venues
            from md.feed_job j left join md.market_close_receipt r using(job_key)
            left join md.feed_attempt a on a.job_key=j.job_key and a.generation=j.generation
            where j.source=? and j.api=? and j.scope=? and j.from_day=? and j.to_day=?
              and (?::text is null or j.round=?) order by j.round desc limit 1
            """,queue.config.source(),dataset,SCOPE,date,date,id,id);
        if(found.isEmpty()) {
            String cause=unavailable(dataset);
            result.put("state",cause==null ? "not_requested" : "unavailable");
            if(cause!=null) result.put("reason",cause);
            return result;
        }
        var r=found.get(0);
        result.put("requestId",r.get("round"));
        if(r.get("available_at") instanceof java.sql.Timestamp known) {
            result.put("state","complete"); result.put("availableAt",known.toInstant().toString());
            result.put("dataVersion",r.get("epoch")+":"+r.get("release_id")); result.put("digest",r.get("digest"));
            result.put("receivedRows",r.get("received_rows")); result.put("rowCount",r.get("included_rows"));
            result.put("excludedRows",r.get("excluded_rows")); result.put("catalogCount",r.get("catalog_count"));
            try {result.put("venueCounts",mapper.readTree((String)r.get("venues")));}
            catch(JsonProcessingException e){throw new IllegalStateException("Invalid saved exchange counts",e);}
        } else {
            result.put("state",switch((String)r.get("state")) {
                case "done","running" -> "running"; case "ready" -> "queued"; case "blocked" -> "blocked"; default -> "failed";
            });
            if(r.get("reason")!=null) result.put("reason",r.get("reason").toString().toLowerCase(Locale.ROOT));
            if(r.get("failure_stage")!=null) {
                result.put("failureStage",r.get("failure_stage")); result.put("failureDetail",r.get("failure_detail"));
            }
        }
        return result;
    }
}

package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.feed.CollectionMonitorData.Attempt;
import cn.tradingagents.marketdata.feed.CollectionMonitorData.Group;
import cn.tradingagents.marketdata.feed.CollectionMonitorData.Stock;
import java.time.*;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

/** Group live and same-day repair work by the closed bar each request was supposed to collect. */
@Service
public class MinuteCollectionMonitor {
    private static final String JOB_SCOPE = """
        j.source=:source AND j.from_day=:day AND j.api IN ('rt_min','rt_min_daily')
        """;
    private static final String STOCKS = """
        WITH listing AS (
            SELECT DISTINCT ON (i.instrument_id) i.symbol,l.list_date,l.delist_date,l.is_retracted
            FROM md.instrument_listing_rev l JOIN md.instrument i USING(instrument_id)
            WHERE :all OR i.symbol IN (:symbols) ORDER BY i.instrument_id,l.release_id DESC
        ), stocks AS (
            SELECT symbol,true AS registered FROM listing WHERE NOT is_retracted AND list_date<=:day
            AND (delist_date IS NULL OR delist_date>=:day)
            UNION
            SELECT f.symbol,false FROM md.frozen_import f WHERE NOT :all AND f.symbol IN (:symbols)
            AND :day BETWEEN f.range_start AND f.range_end AND NOT EXISTS
                (SELECT FROM listing l WHERE l.symbol=f.symbol)
        ), suspension AS (
            SELECT f.symbol,bool_and(left(f.row_key,2)='S:' AND f.canonical->>'suspend_timing'='') full_day
            FROM md.fact_head f JOIN stocks USING(symbol)
            WHERE f.dataset='suspend_d' AND f.trade_date=:day AND NOT f.is_retracted GROUP BY f.symbol
        )
        SELECT s.symbol,s.registered,c.slots::text AS slots,(coalesce(p.full_day,false) AND d.symbol IS NULL) full_day
        FROM stocks s LEFT JOIN md.feed_minute_coverage c ON c.symbol=s.symbol AND c.source=:source AND c.trade_date=:day
        LEFT JOIN suspension p ON p.symbol=s.symbol
        LEFT JOIN md.fact_head d ON d.dataset='daily' AND d.symbol=s.symbol AND d.trade_date=:day
            AND d.row_key='' AND NOT d.is_retracted ORDER BY s.symbol
        """;
    private final NamedParameterJdbcTemplate db;
    private final FeedProperties config;
    private final FeedScheduler scheduler;

    public MinuteCollectionMonitor(JdbcTemplate db, FeedProperties config, FeedScheduler scheduler) {
        this.db = new NamedParameterJdbcTemplate(db);
        this.config = config;
        this.scheduler = scheduler;
    }

    static int dueMinutes(LocalDate day, ZonedDateTime now) {
        LocalDateTime closed = now.withZoneSameInstant(FeedTask.SHANGHAI).minusSeconds(2).toLocalDateTime();
        if (day.isBefore(closed.toLocalDate())) return 240;
        if (day.isAfter(closed.toLocalDate())) return 0;
        int minute = closed.getHour()*60 + closed.getMinute();
        return Math.min(120,Math.max(0,minute-570)) + Math.min(120,Math.max(0,minute-780));
    }
    private static BitSet interval(String slot) {
        String[] bounds=slot.split("/",2);
        LocalTime start=LocalTime.parse(bounds[0]), end=LocalTime.parse(bounds[bounds.length-1]);
        int a=start.getHour()*60+start.getMinute(), b=end.getHour()*60+end.getMinute();
        var range=new BitSet(240);
        if (a<=690 && b>=571) range.set(Math.max(a,571)-571, Math.min(b,690)-570);
        if (a<=900 && b>=781) range.set(Math.max(a,781)-661, Math.min(b,900)-660);
        return range;
    }
    private static OffsetDateTime earlier(OffsetDateTime first, OffsetDateTime candidate) {
        return candidate!=null && (first==null || candidate.isBefore(first)) ? candidate : first;
    }
    private static OffsetDateTime later(OffsetDateTime last, OffsetDateTime candidate) {
        return candidate!=null && (last==null || candidate.isAfter(last)) ? candidate : last;
    }
    private static String iso(OffsetDateTime time) { return time==null ? null : time.toInstant().toString(); }
    private static Long duration(OffsetDateTime first, OffsetDateTime last) {
        return first==null || last==null ? null : Math.max(0,Duration.between(first,last).toMillis());
    }
    private static final class Activity {
        final BitSet covered=new BitSet(240), failed=new BitSet(240), pending=new BitSet(240);
        final boolean suspended;
        boolean running, delayed, blocked, expiredLease, rolled, scheduled;
        int attempts;
        OffsetDateTime first,last;
        String reason, failure;
        Activity(String bits,boolean suspension) {
            if (bits!=null) for(int i=0;i<bits.length();i++) if(bits.charAt(i)=='1') covered.set(i);
            suspended=suspension && covered.isEmpty();
        }
        void apply(String state, String why, BitSet slots, int count, OffsetDateTime begin,
                   OffsetDateTime finish, boolean expired) {
            scheduled=true; attempts+=count; first=earlier(first,begin); last=later(last,finish);
            switch(state) {
                case "failed" -> { failed.or(slots); failure=why; }
                case "blocked" -> { pending.or(slots); blocked=true; reason=why; }
                case "ready" -> { pending.or(slots); delayed=true; if(reason==null) reason=why; }
                case "running" -> { pending.or(slots); expiredLease|=expired; running|=!expired; }
                case "done" -> rolled|="rolled_to_history".equals(why);
                default -> { /* split parents contribute execution history only */ }
            }
        }
    }
    @Transactional(readOnly=true,isolation=Isolation.REPEATABLE_READ)
    public Group readGroup(LocalDate day,String symbol,int offset,int limit) {
        return readGroup(day,symbol,offset,limit,"all");
    }

    @Transactional(readOnly=true,isolation=Isolation.REPEATABLE_READ)
    public Group readGroup(LocalDate day,String symbol,int offset,int limit,String result) {
        ZonedDateTime observed=ZonedDateTime.now(FeedTask.SHANGHAI);
        OffsetDateTime now=observed.toOffsetDateTime();
        var params=new HashMap<String,Object>();
        params.put("source",config.source());params.put("day",day);params.put("now",now);
        params.put("all",config.symbols().contains("*"));
        params.put("symbols",config.symbols().isEmpty()?List.of("*"):config.symbols());
        var calendar=new HashMap<String,Boolean>();
        db.query("""
            SELECT DISTINCT ON(exchange) exchange,CASE WHEN NOT is_retracted THEN is_open END AS opened
            FROM md.calendar_rev WHERE trade_date=:day ORDER BY exchange,release_id DESC
            """,params,(RowCallbackHandler)r->calendar.put(r.getString("exchange"),r.getObject("opened",Boolean.class)));
        boolean historyLost=Boolean.TRUE.equals(db.queryForObject("""
            SELECT exists(SELECT FROM md.minute_day WHERE trade_date=:day AND NOT coverage_known)
            """,params,Boolean.class));
        var activity=new TreeMap<String,Activity>();
        var listedByVenue = new HashMap<String,Integer>();
        db.query(STOCKS,params,(RowCallbackHandler)r->{
            String code = r.getString("symbol");
            activity.put(code, new Activity(r.getString("slots"),r.getBoolean("full_day")));
            if (r.getBoolean("registered")) listedByVenue.merge(FeedTask.exchange(code), 1, Integer::sum);
        });
        loadJobs(params,activity);
        int due=dueMinutes(day,observed);
        Set<String> exchanges=new HashSet<>();
        if(config.symbols().contains("*")) exchanges.addAll(List.of("SSE","SZSE","BSE"));
        else config.symbols().forEach(s->exchanges.add(FeedTask.exchange(s)));
        boolean unknownCalendar=exchanges.stream().anyMatch(e->calendar.get(e)==null);
        String phase=unknownCalendar?"calendar_unknown":exchanges.stream().noneMatch(e->Boolean.TRUE.equals(calendar.get(e)))?"closed":
                historyLost?"expired":due==0?"before_open":due==240?"after_close":
                due==120 && observed.toLocalTime().isAfter(LocalTime.of(11,30))?"lunch":"intraday";
        String feed=!config.enabled()?"disabled":scheduler.isRunning()?"running":"idle";
        String unavailable=!config.enabled()?"feed_disabled":
                config.labelFor("rt_min").equals("unverified") && config.labelFor("rt_min_daily").equals("unverified")
                    ?"minute_label_unverified":!scheduler.minuteAccountAvailable()?"no_authorized_account":null;
        var page=new ArrayList<Stock>();
        long expected=0,success=0,failed=0;
        int matched=0;
        boolean allEnded=true, timingIncomplete=false;
        OffsetDateTime first=null,last=null;
        for(var entry:activity.entrySet()) {
            String code=entry.getKey();
            Activity a=entry.getValue();
            var stock=stock(code,a,calendar.get(FeedTask.exchange(code)),historyLost,due,unavailable,now,
                    day.equals(observed.toLocalDate()));
            expected+=stock.expected();
            if(stock.succeeded()!=null) success+=stock.succeeded();
            if(stock.failed()!=null) failed+=stock.failed();
            first=earlier(first,a.first);
            if(stock.finishedAt()!=null) last=later(last,a.last);
            if(stock.expected()>0 && stock.finishedAt()==null) {
                allEnded=false;
                if(a.first!=null && stock.elapsedMs()==null) timingIncomplete=true;
            }
            if(!code.startsWith(symbol) || !CollectionMonitorData.matchesResult(result,stock.expected(),
                    stock.succeeded(),stock.failed())) continue;
            if(matched>=offset && page.size()<limit) page.add(stock);
            matched++;
        }
        var end=allEnded?last:null;
        boolean unknown=historyLost||unknownCalendar;
        return new Group("minute",day.toString(),config.source(),iso(now),phase,feed,expected,unknown?null:success,
                unknown?null:failed,iso(first),iso(end),
                duration(first,end!=null?end:!timingIncomplete && day.equals(observed.toLocalDate())?now:null),
                matched,withAttempts(page,params,now),scheduler.minutePollingPlan(calendar,listedByVenue));
    }
    private void loadJobs(Map<String,Object> params,Map<String,Activity> activity) {
        if(activity.isEmpty()) return;
        db.query("""
            SELECT j.scope,j.slot,j.state,j.reason,(j.lease_until<=:now) AS expired,
                   count(a.attempt_id) AS attempts,min(a.started_at) first,max(a.finished_at) last
            FROM md.feed_job j LEFT JOIN md.feed_attempt a ON a.job_key=j.job_key
            WHERE """+" "+JOB_SCOPE+" GROUP BY j.job_key",params,(RowCallbackHandler)r->{
            String state=r.getString("state"),why=r.getString("reason");
            BitSet slots=interval(r.getString("slot"));
            OffsetDateTime begin=r.getObject("first",OffsetDateTime.class), finish=r.getObject("last",OffsetDateTime.class);
            int count=r.getInt("attempts");
            boolean expired=r.getBoolean("expired");
            for(String code:r.getString("scope").split(",")) {
                Activity a=activity.get(code);
                if(a!=null) a.apply(state,why,slots,count,begin,finish,expired);
            }
        });
    }

    private static Stock stock(String code,Activity a,Boolean open,boolean lost,int due,String unavailable,
                               OffsetDateTime now,boolean today) {
        int expected=Boolean.TRUE.equals(open) && !a.suspended?due:0;
        BitSet covered=a.covered.get(0,expected), failures=a.failed.get(0,expected);
        failures.andNot(a.pending);failures.andNot(covered);
        long success=covered.cardinality(),failed=failures.cardinality();
        String state,reason=null;
        if(open==null){state="unverified";reason="calendar_unknown";}
        else if(!open){state="closed";reason="market_closed";}
        else if(lost){state="unverified";reason="history_expired";}
        else if(a.suspended){state="suspended";reason="full_day_suspension";}
        else if(due==0){state="before_open";reason="awaiting_first_minute";}
        else if(a.running){state="running";}
        else if(a.expiredLease){state="blocked";reason="lease_expired";}
        else if(success==expected){state="complete";}
        else if(failed>0){state="failed";reason=a.failure;}
        else if(a.blocked || a.delayed){state=a.blocked?"blocked":"pending";reason=a.reason;}
        else if(a.rolled){state="missing";reason="rolled_to_history";}
        else if(a.scheduled || success>0){state="missing";reason="minute_gap";}
        else if(today && unavailable!=null){state="blocked";reason=unavailable;}
        else {state="unplanned";reason="not_scheduled";}
        boolean ended=due==240 && expected>0 && !a.running && !a.expiredLease && !a.delayed && !a.blocked &&
                (success+failed==expected || a.rolled || !today);
        OffsetDateTime end=ended?a.last:null;
        Long elapsed=duration(a.first,end!=null?end:today && !a.expiredLease?now:null);
        boolean unknown=lost||open==null;
        int missing=covered.nextClearBit(0);
        return new Stock(code,state,reason,expected,unknown?null:success,unknown?null:failed,
                unknown?null:success,iso(a.first),iso(end),elapsed,a.attempts,List.of(),
                !unknown && missing<expected?minuteLabel(missing):null,
                !unknown && !covered.isEmpty()?minuteLabel(covered.length()-1):null);
    }
    static String minuteLabel(int index) {
        return index<120?LocalTime.of(9,31).plusMinutes(index).toString():
                LocalTime.of(13,1).plusMinutes(index-120).toString();
    }
    private List<Stock> withAttempts(List<Stock> page,Map<String,Object> params,OffsetDateTime now) {
        if(page.stream().noneMatch(s->s.attemptCount()>0)) return page;
        params.put("page",page.stream().map(Stock::symbol).toList());
        var attempts=new HashMap<String,List<Attempt>>();
        db.query("""
            SELECT t.* FROM (
              SELECT stock.symbol,j.api,j.round,j.slot,j.lease_until,a.account_alias,a.started_at,a.finished_at,
                     a.outcome,a.trace_id,row_number() OVER (PARTITION BY stock.symbol ORDER BY a.started_at DESC,a.attempt_id DESC) AS rank
              FROM md.feed_job j CROSS JOIN LATERAL unnest(string_to_array(j.scope,',')) stock(symbol)
              JOIN md.feed_attempt a ON a.job_key=j.job_key
              WHERE """+" "+JOB_SCOPE+"""
                AND stock.symbol IN (:page)
            ) t WHERE rank<=5 ORDER BY symbol,rank
            """,params,(RowCallbackHandler)r->{
            var start=r.getObject("started_at",OffsetDateTime.class);
            var end=r.getObject("finished_at",OffsetDateTime.class);
            var lease=r.getObject("lease_until",OffsetDateTime.class);
            boolean expired=end==null && lease!=null && !lease.isAfter(now);
            String outcome=expired?"lease_expired":r.getString("outcome");
            attempts.computeIfAbsent(r.getString("symbol"),s->new ArrayList<>()).add(new Attempt(
                    r.getString("api"),r.getString("round"),r.getString("slot"),r.getString("account_alias"),
                    iso(start),iso(end),duration(start,end!=null?end:expired?null:now),outcome,r.getString("trace_id")));
        });
        return page.stream().map(s->new Stock(s.symbol(),s.state(),s.reason(),s.expected(),s.succeeded(),
                s.failed(),s.stored(),s.startedAt(),s.finishedAt(),s.elapsedMs(),s.attemptCount(),
                attempts.getOrDefault(s.symbol(),List.of()),s.firstMissingMinute(),s.latestMinute())).toList();
    }
}

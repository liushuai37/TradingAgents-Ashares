package cn.tradingagents.marketdata.feed;

import java.sql.Date;
import java.time.*;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

final class FeedQueue {
    record Lease(FeedTask task,String alias,long generation,int attempts) {}
    final JdbcTemplate db;
    final TransactionTemplate tx;
    final FeedProperties config;
    final List<String> enabled;
    FeedQueue(JdbcTemplate db,TransactionTemplate tx,FeedProperties config,List<String> enabled){
        this.db=db;this.tx=tx;this.config=config;this.enabled=List.copyOf(enabled);
    }
    private static final String INSERT_JOB = """
            insert into md.feed_job(job_key,source,api,scope,from_day,to_day,slot,round,priority)
            values(?,?,?,?,?,?,?,?,?) on conflict(job_key) do nothing
            """;
    private static Object[] jobArgs(FeedTask t) {
        return new Object[]{t.key(),t.source(),t.api(),t.scope(),t.from(),t.to(),t.slot(),t.round(),t.priority()};
    }
    void add(FeedTask t){
        db.update(INSERT_JOB,jobArgs(t));
    }
    void addAll(List<FeedTask> tasks) {
        if(!tasks.isEmpty()) db.batchUpdate(INSERT_JOB,tasks.stream().map(FeedQueue::jobArgs).toList());
    }
    void bindSource(){
        // One logical provider must retain its upstream identity across restarts and replicas.
        tx.executeWithoutResult(s->{
            db.queryForList("select pg_advisory_xact_lock(hashtextextended(?,907401117))",config.source());
            String endpoint=config.endpoint().normalize().toString();
            String key=db.queryForObject("select 'endpoint:v1:'||encode(sha256(convert_to(?,'UTF8')),'hex')",
                    String.class,endpoint);
            var bound=db.queryForList("select plan_key from md.feed_plan where source=? and plan_key like 'endpoint:v1:%'",
                    String.class,config.source());
            if(bound.isEmpty())db.update("insert into md.feed_plan(source,plan_key) values(?,?)",config.source(),key);
            else if(!bound.equals(List.of(key)))throw new IllegalStateException("Configured endpoint differs from the recorded feed source");
        });
    }
    private record Candidate(FeedTask task,long generation,int attempts){}
    Lease claim(boolean liveOnly){
        return claim(liveOnly,LocalDateTime.now(FeedTask.SHANGHAI),false);
    }
    Lease claim(boolean liveOnly,LocalDate today){
        return claim(liveOnly,today,false);
    }
    Lease claim(boolean liveOnly,LocalDate today,boolean closeBackfillOnly){
        return claim(liveOnly,today.atStartOfDay(),closeBackfillOnly);
    }
    Lease claim(boolean liveOnly,LocalDateTime now,boolean closeBackfillOnly){
        LocalDate today=now.toLocalDate();
        LocalTime target=MinutePolling.latest(now);
        return tx.execute(status->{
            // Serialize only admission and reservation, never the upstream HTTP request.
            db.execute("select pg_advisory_xact_lock(907401117)");
            int active=db.queryForObject("""
                select count(*) from md.feed_job where source=? and state='running' and lease_until>clock_timestamp()
                """,Integer.class,config.source());
            if(active>=config.parallelism())return null;
            if(!closeBackfillOnly && target!=null) {
                // The provider's latest quote stops serving this minute as soon as the next one closes.
                // Rotate the order between minutes so a persistent shortfall does not favor low symbols.
                var fresh=candidates("""
                    AND state IN ('ready','running','blocked') AND priority=1 AND api IN ('rt_min','rt_min_daily') AND from_day=? AND slot=?
                    ORDER BY hashtextextended(scope,?),job_key
                    """,config.source(),today,target.toString(),today.toEpochDay()*1440L+target.toSecondOfDay()/60);
                var lease=admit(fresh,today,target);
                if(lease!=null)return lease;
            }
            // One API's exhausted quota must not idle accounts entitled to other work.
            // Fresh slots have already received first refusal, so skip them in this pass.
            var jobs=candidates("""
                AND (?=false OR priority<50) AND (NOT ? OR scope=? AND api IN ('daily','stk_limit','suspend_d'))
                AND NOT (priority=1 AND api IN ('rt_min','rt_min_daily') AND from_day=? AND slot=?)
                ORDER BY priority,due_at,job_key
                """,config.source(),liveOnly,closeBackfillOnly,MarketCloseRequests.SCOPE,today,target==null?"":target.toString());
            return admit(jobs,today,target);
        });
    }
    private Lease admit(List<Candidate> jobs,LocalDate today,LocalTime target){
            Map<String,Boolean> unavailable=new HashMap<>();
            for(var j:jobs){
                var t=j.task();
                db.update("""
                    update md.feed_attempt set finished_at=clock_timestamp(),outcome='lease_expired'
                    where job_key=? and generation=? and finished_at is null
                    """,t.key(),j.generation());
                if(t.indexMinutes()&&!t.api().equals("idx_mins")&&t.from().isBefore(today)){
                    defer(t.key(),"done","historical_index_window",0);
                    continue;
                }
                if(t.minutes()&&!t.api().equals("stk_mins")&&t.from().isBefore(today)){
                    for(String symbol:t.scope().split(","))
                        add(new FeedTask(t.source(),"stk_mins",symbol,t.from(),t.to(),"09:31/15:00","rollover",24));
                    defer(t.key(),"done","rolled_to_history",0);
                    continue;
                }
                if(t.api().equals("rt_min") && target!=null && t.from().equals(today) && !t.slot().contains("/")
                        && LocalTime.parse(t.slot()).isBefore(target)){
                    // A latest-only response can no longer satisfy this lease. The repair endpoint
                    // returns today's accumulated quotes; one request covers all older queued slots
                    // for the same stock. The job key prevents duplicate recovery at this boundary.
                    if(MinutePolling.available(config,enabled,"rt_min_daily")) {
                        String slot="09:31/"+MinutePolling.previous(target);
                        addAll(Arrays.stream(t.scope().split(",")).map(symbol->new FeedTask(t.source(),
                                "rt_min_daily",symbol,t.from(),t.to(),slot,"late",24)).toList());
                    }
                    defer(t.key(),"failed","live_window_elapsed",0);
                    continue;
                }
                if(j.attempts()>=config.maxAttempts()){
                    defer(t.key(),"failed","attempt_limit",0);continue;
                }
                if(t.minutes() && config.labelFor(t.api()).equals("unverified")){
                    defer(t.key(),"blocked","minute_label_unverified",300);continue;
                }
                Boolean unavailableWithCredentials=unavailable.get(t.api());
                if(unavailableWithCredentials!=null){
                    deferUnavailable(t,unavailableWithCredentials);
                    continue;
                }
                if(t.api().equals("stk_mins")){
                    var day=db.queryForList("""
                        select case when is_retracted then null else is_open end from md.calendar_rev where exchange=?
                        and trade_date=? order by release_id desc limit 1
                        """,Boolean.class,FeedTask.exchange(t.scope()),t.from());
                    if(day.isEmpty()||day.get(0)==null){
                        defer(t.key(),"blocked","calendar_unknown",5);continue;
                    }
                    if(!day.get(0)){defer(t.key(),"done","market_closed",0);continue;}
                }
                // Overlapping real-time, catch-up and historical requests share a fact domain.
                // A lagging request from an older lease cannot overtake a newer publication.
                if(Boolean.TRUE.equals(db.queryForObject("""
                        select exists(select 1 from md.feed_job where source=? and job_key<>?
                        and state='running' and lease_until>clock_timestamp() and from_day<=? and to_day>=?
                        and (api=? or (? and api in ('rt_min','rt_min_daily','stk_mins'))
                             or (? and api in ('rt_idx_min','rt_idx_min_daily','idx_mins')))
                        and (scope='A_SHARES' or ?='A_SHARES' or string_to_array(scope,',') && string_to_array(?,','))
                        and (slot='' or split_part(slot,'/',1)<=? and
                          coalesce(nullif(split_part(slot,'/',2),''),split_part(slot,'/',1))>=?))
                        """,Boolean.class,t.source(),t.key(),t.to(),t.from(),t.api(),t.minutes(),t.indexMinutes(),t.scope(),t.scope(),
                        t.slot().substring(t.slot().lastIndexOf('/')+1),t.slot().split("/",-1)[0]))){
                    if(t.api().equals("rt_min") || t.api().equals("rt_min_daily"))
                        defer(t.key(),"ready","overlapping_lease",1);
                    continue;
                }
                String alias=null;double best=-1;boolean capable=false;
                for(String name:enabled){
                    var a=config.accounts().get(name);
                    if(!a.apis().contains(t.api()))continue;
                    capable=true;
                    boolean cooled=Boolean.TRUE.equals(db.queryForObject("""
                        select exists(select 1 from md.feed_cooldown where domain in (?,?,?) and until_at>now())
                        """,Boolean.class,"account:"+name,"group:"+a.quotaGroup(),"api:"+name+":"+t.api()));
                    if(cooled)continue;
                    var usage=db.queryForMap("""
                        select count(*) filter(where account_alias=?) ad,
                        count(*) filter(where quota_group=?) gd,
                        count(*) filter(where account_alias=? and started_at>now()-interval '60 seconds') am,
                        count(*) filter(where quota_group=? and started_at>now()-interval '60 seconds') gm,
                        count(*) filter(where account_alias=? and api=? and started_at>now()-interval '60 seconds') pm
                        from md.feed_attempt where started_at>now()-interval '24 hours' and (account_alias=? or quota_group=?)
                        """,name,a.quotaGroup(),name,a.quotaGroup(),name,t.api(),name,a.quotaGroup());
                    int slots=db.queryForObject("""
                        select count(*) from md.feed_job where assigned_account=? and state='running' and lease_until>now()
                        """,Integer.class,name);
                    if(slots>=a.parallelism() || count(usage,"ad")>=a.perDay() || count(usage,"gd")>=a.groupPerDay()
                            ||count(usage,"am")>=a.perMinute() ||count(usage,"gm")>=a.groupPerMinute()
                            ||count(usage,"pm")>=a.apiPerMinute().getOrDefault(t.api(),a.perMinute())) continue;
                    double score=(a.perMinute()-count(usage,"am"))/(double)a.perMinute()-slots;
                    if(score>best || alias==null){alias=name;best=score;}
                }
                if(alias==null){
                    unavailable.put(t.api(),capable);
                    deferUnavailable(t,capable);
                    continue;
                }
                long gen=j.generation()+1;
                db.update("""
                    update md.feed_job set state='running',generation=?,attempts=attempts+1,assigned_account=?,
                    lease_until=clock_timestamp()+make_interval(secs=>?),reason=null where job_key=?
                    """,gen,alias,t.marketClose() ? 180 : 90,t.key());
                db.update("""
                    insert into md.feed_attempt(job_key,generation,account_alias,quota_group,api)
                    values(?,?,?,?,?)
                    """,t.key(),gen,alias,config.accounts().get(alias).quotaGroup(),t.api());
                return new Lease(t,alias,gen,j.attempts()+1);
            }
            return null;
    }
    private void deferUnavailable(FeedTask task,boolean capable) {
        defer(task.key(),capable?"ready":"blocked",capable?"quota_or_concurrency":"no_authorized_account",capable?2:300);
    }
    private List<Candidate> candidates(String selection,Object... args){
        return db.query("""
                SELECT * FROM md.feed_job WHERE source=? AND
                ((state IN ('ready','blocked') AND due_at<=now()) OR (state='running' AND lease_until<now()))
                """+selection+" LIMIT 12 FOR UPDATE SKIP LOCKED",
                (r,i)->new Candidate(new FeedTask(r.getString("source"),r.getString("api"),r.getString("scope"),
                        r.getObject("from_day",LocalDate.class),r.getObject("to_day",LocalDate.class),r.getString("slot"),
                        r.getString("round"),r.getInt("priority")),r.getLong("generation"),r.getInt("attempts")),args);
    }
    private static long count(Map<String,Object> row,String key){return ((Number)row.get(key)).longValue();}
    private void defer(String key,String state,String reason,int seconds){
        db.update("""
            update md.feed_job set state=?,reason=?,due_at=clock_timestamp()+make_interval(secs=>?),lease_until=null,
            assigned_account=null where job_key=?
            """,state,reason,seconds,key);
    }
    private void lock(Lease l){
        if(db.queryForList("""
            select job_key from md.feed_job where job_key=? and generation=? and state='running'
            and lease_until>clock_timestamp() for update
            """,String.class,l.task().key(),l.generation()).isEmpty()) throw new StaleLease();
    }
    static final class StaleLease extends RuntimeException {}
    void attachTrace(Lease lease, String traceId) {
        int updated = db.update("""
                update md.feed_attempt set trace_id=? where job_key=? and generation=? and finished_at is null
                """, traceId, lease.task().key(), lease.generation());
        if (updated == 0) throw new StaleLease();
    }
    private void outcome(Lease l,String state,String reason,int delay){
        defer(l.task().key(),state,reason,delay);
        db.update("update md.feed_attempt set finished_at=clock_timestamp(),outcome=? where job_key=? and generation=?",
                reason,l.task().key(),l.generation());
    }
    // Must run inside the publisher's transaction, including the unchanged/empty-response path.
    void complete(Lease l,Runnable related){
        lock(l);
        db.queryForObject("""
            select set_config('md.feed_attempt_id',attempt_id::text,true) from md.feed_attempt
            where job_key=? and generation=?
            """,String.class,l.task().key(),l.generation());
        related.run();
        outcome(l,"done","ok",0);
    }
    String split(Lease l){
        return tx.execute(s->{lock(l);var pieces=l.task().split();pieces.forEach(this::add);
            String state=pieces.isEmpty()?"failed":"split";
            outcome(l,state,pieces.isEmpty()?"truncated_unsplittable":"split",0);
            return state;});
    }
    String fail(Lease l,TuShareFeed.Failure why,long delay){
        return tx.execute(s->{lock(l);var a=config.accounts().get(l.alias());
            String domain=switch(why){
                case RATE->"group:"+a.quotaGroup();case PERMISSION->"api:"+l.alias()+":"+l.task().api();
                case TOKEN->"account:"+l.alias();default->null;};
            if(domain!=null){
                long pause=why==TuShareFeed.Failure.RATE?delay:3600;
                db.update("""
                    insert into md.feed_cooldown values(?,clock_timestamp()+make_interval(secs=>?),?)
                    on conflict(domain) do update set until_at=greatest(md.feed_cooldown.until_at,excluded.until_at),reason=excluded.reason
                    """,domain,pause,why.name());
            }
            boolean fatal=why==TuShareFeed.Failure.INVALID||l.attempts()>=config.maxAttempts();
            outcome(l,fatal?"failed":"ready",why.name(),domain==null?Math.min(120,1<<Math.min(6,l.attempts())):1);
            return fatal?"failed":"retry";
        });
    }
    void once(String key,Runnable work){
        tx.executeWithoutResult(s->{
            if(db.update("insert into md.feed_plan(source,plan_key) values(?,?) on conflict do nothing",config.source(),key)==1)work.run();
        });
    }
    record Target(String symbol,LocalDate listed,LocalDate delisted){}
    List<Target> targets(LocalDate from,LocalDate to) {
        var requested=Set.copyOf(config.symbols());boolean all=requested.contains("*");
        var targets=db.query("""
            with latest as (select distinct on(instrument_id) * from md.instrument_listing_rev
                order by instrument_id,release_id desc)
            select i.symbol,l.list_date,l.delist_date from latest l join md.instrument i using(instrument_id)
            where not l.is_retracted and l.list_date<=? and (l.delist_date is null or l.delist_date>=?)
            order by i.symbol
            """,(r,i)->new Target(r.getString(1),r.getObject(2,LocalDate.class),r.getObject(3,LocalDate.class)),to,from);
        return all?targets:targets.stream().filter(t->requested.contains(t.symbol())).toList();
    }
    boolean open(String exchange,LocalDate day){
        return Boolean.TRUE.equals(db.query("""
            select (is_open and not is_retracted) from md.calendar_rev where exchange=? and trade_date=?
            order by release_id desc limit 1
            """,r->r.next()?r.getBoolean(1):null,exchange,day));
    }
    boolean planned(String key){
        return Boolean.TRUE.equals(db.queryForObject("select exists(select 1 from md.feed_plan where source=? and plan_key=?)",
                Boolean.class,config.source(),key));
    }
}

package cn.tradingagents.marketdata.feed;

import java.time.*;
import java.util.*;
import java.util.stream.Collectors;
import cn.tradingagents.marketdata.store.MarketPublisher;

final class FeedPlanner {
    static final LocalTime DAILY_CUTOFF = LocalTime.of(16, 5);
    final FeedQueue q;
    final FeedProperties c;
    final MarketPublisher publisher;
    FeedPlanner(FeedQueue q,MarketPublisher publisher){this.q=q;this.c=q.config;this.publisher=publisher;}
    private Set<String> exchanges(){
        if(c.symbols().contains("*"))return Set.of("SSE","SZSE","BSE");
        var exchanges=c.symbols().stream().map(FeedTask::exchange).collect(Collectors.toSet());
        if (authorized("index_daily")||authorized("sw_daily")||authorized("idx_mins")||
                authorized("rt_idx_min")||authorized("rt_idx_min_daily")) {
            exchanges.add("SSE");
            for(String symbol:c.benchmarkSymbols()) if(!symbol.endsWith(".CSI")) exchanges.add(FeedTask.exchange(symbol));
        }
        return exchanges;
    }
    private boolean authorized(String api){
        return q.enabled.stream().anyMatch(alias->c.accounts().get(alias).apis().contains(api));
    }
    private LocalDate beginning(LocalDate day){return c.historyStart()!=null?c.historyStart():day.minusYears(c.historyYears());}
    private FeedTask task(String api,String scope,LocalDate from,LocalDate to,String slot,String round,int priority){
        return new FeedTask(c.source(),api,scope,from,to,slot,round,priority);
    }
    void plan(LocalDateTime now) {
        LocalDate day=now.toLocalDate(), first=beginning(day);
        q.once("prune-recovery:"+day+"T"+now.getHour(),()->
                q.db.update("update md.feed_minute_recovery set payload=null where expires_at<=now() and payload is not null"));
        var exchanges=exchanges();
        // Calendar fetches cover non-trading dates, including tomorrow across a restart.
        q.once("reference:"+day+":"+first+":"+new TreeSet<>(exchanges),()->{
            for(String ex:exchanges){
                for(String status:List.of("L","D","P"))q.add(task("stock_basic",ex+":"+status,day,day,"",day.toString(),8));
                for(LocalDate a=first;a.isBefore(day.plusDays(8));){
                    LocalDate b=LocalDate.of(a.getYear(),12,31);
                    if(b.isAfter(day.plusDays(7)))b=day.plusDays(7);
                    String round=b.isBefore(day.minusDays(7))?"history":day.toString();
                    q.add(task("trade_cal",ex,a,b,"",round,7));a=b.plusDays(1);
                }
            }
        });
        if(!c.labelFor("rt_min").equals("unverified")||!c.labelFor("rt_min_daily").equals("unverified")){
            for(String ex:exchanges)if(q.open(ex,day)) scheduleMinutes(ex,now);
        }
        LocalDate end=now.toLocalTime().isBefore(DAILY_CUTOFF)?day.minusDays(1):day;
        planMarketClose(end);
        planHistory(first,end);
        planIndexes(now,first,end);
        planIndexMinutes(now);
        if(authorized("stk_limit") && !now.toLocalTime().isBefore(LocalTime.of(9,15))){
            for(String ex:exchanges) if(q.open(ex,day))
                q.once("limit-prices:"+ex+":"+day,()->{
                    for(var target:q.targets(day,day)) if(FeedTask.exchange(target.symbol()).equals(ex))
                        q.add(task("stk_limit",target.symbol(),day,day,"","opening",15));
                });
        }
        archive();
        rollMinutes(day);
    }

    void planMarketClose(LocalDate through) {
        if(!c.symbols().contains("*")) return;
        // The last actually open session handles holidays and a restart before today's close.
        LocalDate day=q.db.queryForObject("""
            select max(last_open) from (values ('SSE'),('SZSE'),('BSE')) venues(exchange)
            cross join lateral (
                select max(trade_date) last_open from md.fact_head h
                where h.dataset='trade_cal' and h.symbol=venues.exchange and h.trade_date<=?
                  and not h.is_retracted and h.canonical->>'is_open'='1'
            ) d
            """,LocalDate.class,through);
        if(day==null) return;
        for(String dataset:MarketCloseRequests.DATASETS) {
            if(authorized(dataset))
                q.once("close-section:"+dataset+":"+day,()->MarketCloseRequests.plan(q,dataset,day));
        }
    }
    private void planIndexes(LocalDateTime now,LocalDate first,LocalDate end){
        LocalDate day=now.toLocalDate();
        if(authorized("index_basic")||authorized("index_classify"))q.once("index-directory:"+day,()->{
            if(authorized("index_basic"))for(String symbol:c.benchmarkSymbols())
                q.add(task("index_basic",symbol,day,day,"","reference",10));
            if(authorized("index_classify"))q.add(task("index_classify","SW2021",day,day,"","reference",10));
        });
        if(authorized("index_member_all")) planMemberships(day,first,end);
        if(authorized("index_daily"))for(String symbol:c.benchmarkSymbols()) indexHistory("index_daily",symbol,first,end);
        if(authorized("idx_mins") && !c.labelFor("idx_mins").equals("unverified"))
            for(String symbol:c.benchmarkSymbols()) indexHistory("idx_mins",symbol,first,
                    now.toLocalTime().isBefore(LocalTime.of(21,30)) ? day.minusDays(1) : day);
        if(authorized("sw_daily")){
            var industries=q.db.queryForList("""
                select distinct symbol from md.fact_head where dataset='index_classify' and not is_retracted
                and canonical->>'level'='L1' and coalesce(canonical->>'is_pub','1') <> '0'
                """,String.class);
            for(String symbol:industries)indexHistory("sw_daily",symbol,first,end);
        }
    }
    private void planMemberships(LocalDate day,LocalDate first,LocalDate end) {
        boolean all = c.symbols().contains("*");
        var configured = new TreeSet<>(c.symbols());
        String key = "members:"+day;
        if(!all) key += ":"+UUID.nameUUIDFromBytes(String.join(",",configured).getBytes(java.nio.charset.StandardCharsets.UTF_8));
        if(q.planned(key)) return;
        if(all && Boolean.TRUE.equals(q.db.queryForObject("""
                select exists(select from md.feed_job where source=? and api='stock_basic' and from_day=? and state<>'done')
                """,Boolean.class,c.source(),day))) return;
        q.once(key,()->{
            Collection<String> stocks = all ? q.targets(first,end).stream().map(FeedQueue.Target::symbol).toList() : configured;
            for(String symbol:stocks) for(String current:List.of("Y","N"))
                q.add(task("index_member_all",symbol,day,day,current,"membership",65));
        });
    }
    private void planIndexMinutes(LocalDateTime now) {
        boolean cumulative=authorized("rt_idx_min_daily") && !c.labelFor("rt_idx_min_daily").equals("unverified");
        if(!cumulative && (!authorized("rt_idx_min") || c.labelFor("rt_idx_min").equals("unverified")))return;
        LocalDate day=now.toLocalDate();
        LocalTime end=now.minusSeconds(2).toLocalTime().withNano(0).withSecond(0);
        if(end.isAfter(LocalTime.of(15,0)))end=LocalTime.of(15,0);
        if(!FeedTask.isTradingMinute(end))return;
        String slot=cumulative?"09:31/"+end:end.toString();
        for(String exchange:List.of("SSE","SZSE","BSE")) {
            var symbols=c.benchmarkSymbols().stream()
                    .filter(s->(s.endsWith(".CSI")?"SSE":FeedTask.exchange(s)).equals(exchange)).toList();
            if(symbols.isEmpty()||!q.open(exchange,day))continue;
            q.once("index-minute:"+exchange+":"+day+":"+slot,()->{
                if(cumulative)for(String symbol:symbols)q.add(task("rt_idx_min_daily",symbol,day,day,slot,"intraday",9));
                else q.add(task("rt_idx_min",String.join(",",symbols),day,day,slot,"intraday",9));
            });
        }
    }

    private void indexHistory(String api,String symbol,LocalDate first,LocalDate end){
        String policy=api+":"+(c.historyStart()==null?"years:"+c.historyYears():first);
        var through=q.db.queryForList("select scheduled_through from md.feed_history where source=? and symbol=? and start_policy=?",
                LocalDate.class,c.source(),symbol,policy);
        LocalDate start=through.isEmpty()?first:through.get(0).plusDays(1);
        if(start.isAfter(end))return;
        String exchange=symbol.endsWith(".BJ")?"BSE":symbol.endsWith(".SZ")?"SZSE":"SSE";
        var dates=calendar(exchange,start,end);
        if(dates==null)return;
        q.tx.executeWithoutResult(s->{
            int chunk=api.equals("idx_mins")?10:120;
            for(int n=0;n<dates.size();n+=chunk)
                q.add(task(api,symbol,dates.get(n),dates.get(Math.min(n+chunk-1,dates.size()-1)),
                           api.equals("idx_mins")?"09:31/15:00":"","history",65));
            q.db.update("""
                insert into md.feed_history values(?,?,?,?) on conflict(source,symbol,start_policy) do update
                set scheduled_through=greatest(md.feed_history.scheduled_through,excluded.scheduled_through)
                """,c.source(),symbol,policy,end);
        });
    }
    private void planHistory(LocalDate first, LocalDate end) {
        if(first.isAfter(end))return;
        String policy=c.historyStart()==null?"years:"+c.historyYears():first.toString();
        Map<String,LocalDate> through=new HashMap<>();
        q.db.query("select symbol,scheduled_through from md.feed_history where source=? and start_policy=?",
                (org.springframework.jdbc.core.RowCallbackHandler) r->through.put(r.getString(1),r.getObject(2,LocalDate.class)),c.source(),policy);
        var targets=q.targets(first,end);
        Map<CalendarWindow,List<LocalDate>> open=new HashMap<>();
        Map<String,Boolean> closeOpen=new HashMap<>();
        Set<String> queuedCloses=null;
        int count=0;
        for(var t:targets){
            LocalDate limit=t.delisted()!=null&&t.delisted().isBefore(end)?t.delisted():end;
            var old=through.get(t.symbol());
            if(old!=null&&!old.isBefore(limit))continue;
            String ex=FeedTask.exchange(t.symbol());
            var start=old==null||old.isBefore(first)?first:old.plusDays(1);
            var window=new CalendarWindow(ex,start,end);
            if(!open.containsKey(window))open.put(window,calendar(ex,start,end));
            var dates=open.get(window);
            if(dates==null){
                // Missing older calendar rows cannot settle the history cursor, but an
                // observed open session can already be collected for today's listed stocks.
                if(!limit.equals(end)||!closeOpen.computeIfAbsent(ex,k->q.open(k,end)))continue;
                if(queuedCloses==null)queuedCloses=coveredStocks(end);
                if(queuedCloses.add(t.symbol())){
                    q.tx.executeWithoutResult(s->{
                        addDailyJobs(t.symbol(),end,end,"eod",12);
                        recordArchiveDates(ex,List.of(end));
                    });
                    if(++count>=20)break;
                }
                continue;
            }
            int since=t.listed()==null?0:Collections.binarySearch(dates,t.listed());
            int until=Collections.binarySearch(dates,limit);
            int upper=until>=0?until+1:-until-1;
            var eligible=dates.subList(since>=0?since:-since-1,upper);
            // On first admission batch older history, reserving the latest eligible session
            // for end-of-day. An existing cursor resumes with one independently tracked
            // triplet per missed session, including when the service was offline overnight.
            int historyCount=old==null?eligible.size():0;
            if(historyCount>0 && upper==dates.size())historyCount--;
            final int incrementalStart=historyCount;
            q.tx.executeWithoutResult(s->{
                // A competing planner may already have advanced this stock. Claim the
                // cursor and enqueue its work in one transaction, or retry next tick.
                int advanced=q.db.update("""
                    insert into md.feed_history values(?,?,?,?) on conflict(source,symbol,start_policy) do update
                    set scheduled_through=excluded.scheduled_through where md.feed_history.scheduled_through=?
                    """,c.source(),t.symbol(),policy,limit,old);
                if(advanced==0||eligible.isEmpty())return;
                // A close may have been queued before the historical calendar arrived.
                // Do not include its date inside an earlier or later backfill range.
                Set<LocalDate> queued=incrementalStart==0?Set.of():new HashSet<>(q.db.queryForList("""
                    select from_day from md.feed_job where source=? and scope=? and api='daily'
                    and round='eod' and state<>'split' and from_day=to_day and to_day between ? and ?
                    """,LocalDate.class,c.source(),t.symbol(),eligible.get(0),eligible.get(incrementalStart-1)));
                for(int i=0;i<incrementalStart;){
                    var from=eligible.get(i);
                    if(queued.contains(from)){i++;continue;}
                    int next=i+1;
                    var last=from.plusDays(119);
                    while(next<incrementalStart && !queued.contains(eligible.get(next)) &&
                            !eligible.get(next).isAfter(last))next++;
                    addDailyJobs(t.symbol(),from,eligible.get(next-1),"history",70);
                    i=next;
                }
                for(var day:eligible.subList(incrementalStart,eligible.size())){
                    int priority=day.equals(dates.get(dates.size()-1))?12:30;
                    addDailyJobs(t.symbol(),day,day,"eod",priority);
                }
                recordArchiveDates(ex,eligible);
            });
            // Bound planning writes per tick when a whole exchange is first onboarded.
            if(++count>=20)break;
        }
    }
    private Set<String> coveredStocks(LocalDate day){
        return new HashSet<>(q.db.queryForList("""
            select scope from md.feed_job where source=? and api in ('daily','adj_factor','suspend_d')
            and round in ('eod','history') and state<>'split' and from_day<=? and to_day>=?
            group by scope having count(distinct api)=3
            """,String.class,c.source(),day,day));
    }
    private void recordArchiveDates(String exchange,List<LocalDate> dates){
        q.db.update("""
            insert into md.feed_archive(source,exchange,trade_date)
            select ?,?,d from unnest(?::date[]) d on conflict do nothing
            """,c.source(),exchange,dates.stream().map(LocalDate::toString)
                .collect(Collectors.joining(",","{","}")));
    }
    private record CalendarWindow(String exchange, LocalDate start, LocalDate end){}
    private void addDailyJobs(String symbol,LocalDate from,LocalDate to,String round,int priority){
        for(String api:List.of("daily","adj_factor","suspend_d"))
            q.add(task(api,symbol,from,to,"",round,priority));
        if(authorized("stk_limit")) q.add(task("stk_limit",symbol,from,to,"",round,priority));
    }
    private List<LocalDate> calendar(String ex,LocalDate from,LocalDate to){
        var days=new ArrayList<LocalDate>();int[] count={0};
        q.db.query("""
            select distinct on(trade_date) trade_date,is_open,is_retracted from md.calendar_rev
            where exchange=? and trade_date between ? and ? order by trade_date,release_id desc
            """,(org.springframework.jdbc.core.RowCallbackHandler) r->{
                if(!r.getBoolean(3)){count[0]++;if(r.getBoolean(2))days.add(r.getObject(1,LocalDate.class));}
            },ex,from,to);
        return count[0]==to.toEpochDay()-from.toEpochDay()+1?days:null;
    }
    private void scheduleMinutes(String ex, LocalDateTime now) {
        var day=now.toLocalDate();var last=now.minusSeconds(2).toLocalTime().withSecond(0).withNano(0);
        if(last.isBefore(LocalTime.of(9,31)))return;
        if(last.isAfter(LocalTime.of(15,0)))last=LocalTime.of(15,0);
        if(last.isAfter(LocalTime.of(11,30))&&last.isBefore(LocalTime.of(13,1)))last=LocalTime.of(11,30);
        LocalTime target=last;
        if(authorized("rt_min_daily") && !c.labelFor("rt_min_daily").equals("unverified") && !now.toLocalTime().isBefore(LocalTime.of(15,5))) {
            String key="minutes-review:"+day+":"+ex;
            if(!q.planned(key)){
                var stocks=q.targets(day,day).stream().filter(t->ex.equals(FeedTask.exchange(t.symbol()))).toList();
                if(!stocks.isEmpty())q.once(key,()->stocks.forEach(t->
                        q.add(task("rt_min_daily",t.symbol(),day,day,"09:31/15:00","close-review",24))));
            }
        }
        var prevRow=q.db.query("select scheduled_through from md.feed_minute_clock where source=? and exchange=? and trade_date=?",
                (r,i)->r.getObject(1,LocalTime.class),c.source(),ex,day);
        if(!prevRow.isEmpty()&&!prevRow.get(0).isBefore(target))return;
        var symbols=q.targets(day,day).stream().map(FeedQueue.Target::symbol).filter(s->ex.equals(FeedTask.exchange(s))).toList();
        if(symbols.isEmpty())return;
        q.tx.executeWithoutResult(s->{
            q.db.update("insert into md.feed_minute_clock values(?,?,?,time '09:30') on conflict do nothing",c.source(),ex,day);
            var previous=q.db.queryForObject("select scheduled_through from md.feed_minute_clock where source=? and exchange=? and trade_date=? for update",
                    LocalTime.class,c.source(),ex,day);
            if(!previous.isBefore(target))return;
            LocalTime lower=previous.plusMinutes(1),upper=target.minusMinutes(1);
            if(!c.labelFor("rt_min_daily").equals("unverified")&&!upper.isBefore(lower))for(String sym:symbols){
                q.add(task("rt_min_daily",sym,day,day,lower+"/"+upper,"gap",24));
            }
            if(!c.labelFor("rt_min").equals("unverified")){
                for(int i=0;i<symbols.size();i+=100)q.add(task("rt_min",String.join(",",symbols.subList(i,Math.min(i+100,symbols.size()))),
                        day,day,target.toString(),"closed",1));
            }else for(String symbol:symbols)
                q.add(task("rt_min_daily",symbol,day,day,target.toString(),"closed",1));
            q.db.update("update md.feed_minute_clock set scheduled_through=? where source=? and exchange=? and trade_date=?",target,c.source(),ex,day);
        });
    }
    private void archive(){
        // A historical batch can span many sessions. Only archive after its queued facts have settled.
        var due=q.db.query("""
            select exchange,trade_date,rounds from md.feed_archive a where source=? and state='ready' and retry_at<=now()
            and not exists(select 1 from md.feed_job j where j.source=a.source and j.api in ('daily','adj_factor','suspend_d')
              and j.state in ('running','ready') and a.trade_date between j.from_day and j.to_day)
            order by trade_date desc limit 4
            """,(r,i)->new Archive(r.getString(1),r.getObject(2,LocalDate.class),r.getInt(3)),c.source());
        for(var a:due){
            var targets=q.targets(a.day,a.day).stream().map(FeedQueue.Target::symbol).filter(sym->FeedTask.exchange(sym).equals(a.exchange)).toList();
            if(targets.isEmpty())continue;
            publisher.archiveDay(a.exchange,a.day,targets);
            q.tx.executeWithoutResult(s->{
                var pending=q.db.query("""
                    select jsonb_array_elements_text(coalesce(details->'pendingSymbols','[]'::jsonb)) from
                    (select details from md.archive_day_rev where exchange=? and trade_date=? order by release_id desc limit 1) a
                    """,(r,i)->r.getString(1),a.exchange,a.day);
                var missingFactors=q.db.queryForList("""
                    select x from unnest(?::text[]) x where exists(select from md.fact_head f where f.dataset='daily'
                    and f.symbol=x and f.trade_date=? and not is_retracted) and not exists(select from md.fact_head f
                    where f.dataset='adj_factor' and f.symbol=x and f.trade_date=? and not is_retracted)
                    """,String.class,String.join(",",targets).transform(v->"{"+v+"}"),a.day,a.day);
                if(a.round<c.maxAttempts())for(String sym:missingFactors)
                    q.add(task("adj_factor",sym,a.day,a.day,"","repair:"+a.round,30));
                if(a.round<c.maxAttempts())for(String sym:pending) for(String api:List.of("daily","adj_factor","suspend_d"))
                    q.add(task(api,sym,a.day,a.day,"","repair:"+a.round,30));
                q.db.update("""
                    update md.feed_archive set state=?,retry_at=now()+interval '30 minutes',rounds=rounds+1
                    where source=? and exchange=? and trade_date=? and rounds=?
                    """,pending.isEmpty()&&missingFactors.isEmpty()?"done":a.round>=c.maxAttempts()?"partial":"ready",c.source(),a.exchange,a.day,a.round);
            });
        }
    }
    private record Archive(String exchange,LocalDate day,int round){}
    private void rollMinutes(LocalDate today){
        Set<String> exchanges=exchanges();
        // Only rotate dates actually tracked by this source; leave unresolved archives for recovery.
        var days=q.db.query("select distinct trade_date from md.feed_minute_clock where source=? and trade_date<=? order by trade_date desc",
                (r,i)->r.getObject(1,LocalDate.class),c.source(),today);
        if(days.isEmpty())return;
        LocalDate current=days.get(0);
        boolean currentSealed=q.planned("seal:"+current);
        if(!currentSealed && archived(exchanges,current) && !Boolean.TRUE.equals(q.db.queryForObject("""
                select exists(select from md.feed_job where source=? and from_day=? and api in ('rt_min','rt_min_daily')
                and state in ('ready','running'))
                """,Boolean.class,c.source(),current))){
            publisher.sealMinutes(current);
            q.once("seal:"+current,()->{});
            currentSealed=true;
        }
        // During D keep both D and its predecessor. Completing D's archive ends that handoff.
        for(int i=currentSealed?1:2;i<days.size();i++){
            var day=days.get(i);String key="expire:"+day;
            if(q.planned(key))continue;
            if(archived(exchanges,day)){
                publisher.sealMinutes(day);
                publisher.expireMinutes(day);
                q.once(key,()->q.db.update("""
                    delete from md.feed_missing_minute where source=? and minute_end>=? and minute_end<?
                    """,c.source(),day.atStartOfDay(),day.plusDays(1).atStartOfDay()));
            }
        }
    }
    private boolean archived(Set<String> exchanges,LocalDate day){
        var open=exchanges.stream().filter(ex->q.open(ex,day)).toList();
        return !open.isEmpty()&&open.stream().allMatch(ex->Boolean.TRUE.equals(q.db.queryForObject("""
                select exists(select from md.feed_archive where source=? and exchange=? and trade_date=? and state='done')
                """,Boolean.class,c.source(),ex,day)));
    }
}

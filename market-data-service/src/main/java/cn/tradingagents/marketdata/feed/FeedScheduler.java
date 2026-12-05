package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.store.MarketPublisher;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.trace.Span;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import org.slf4j.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.SmartLifecycle;
import org.springframework.core.env.Environment;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@Component
@EnableConfigurationProperties(FeedProperties.class)
public final class FeedScheduler implements SmartLifecycle {
    private static final Logger LOG=LoggerFactory.getLogger(FeedScheduler.class);
    private final FeedProperties config;
    private final MarketPublisher publisher;
    private final ObjectMapper mapper;
    private final Environment env;
    private final FeedQueue queue;
    private final Clock clock;
    private final FeedPlanner planner;
    private final boolean closeBackfillOnly;
    private final FeedTelemetry telemetry;
    private final OpenTelemetry openTelemetry;
    private volatile boolean running;
    private ScheduledThreadPoolExecutor scheduler;
    private TuShareFeed feed;
    @Autowired
    public FeedScheduler(FeedProperties properties, MarketPublisher publisher, JdbcTemplate db,
                         PlatformTransactionManager manager,ObjectMapper mapper,Environment env,OpenTelemetry telemetry) {
        this(properties,publisher,db,manager,mapper,env,telemetry,Clock.system(FeedTask.SHANGHAI));
    }
    FeedScheduler(FeedProperties properties, MarketPublisher publisher, JdbcTemplate db,
                  PlatformTransactionManager manager,ObjectMapper mapper,Environment env,OpenTelemetry telemetry,Clock clock) {
        this.clock=clock.withZone(FeedTask.SHANGHAI);
        this.publisher=publisher;this.mapper=mapper;this.env=env;
        this.openTelemetry=telemetry;
        this.telemetry=new FeedTelemetry(telemetry);
        this.config=defaultAccount(properties,env);
        this.closeBackfillOnly=env.getProperty("market.feed.close-backfill-only",Boolean.class,false);
        var aliases=new ArrayList<>(config.accounts().keySet());Collections.sort(aliases);
        // Aliases without installed credentials do not consume attempts.
        aliases.removeIf(a->secret(a)==null);
        var different=new HashSet<String>();
        for(String alias:aliases)if(!different.add(secret(alias)))
            throw new IllegalArgumentException("duplicate feed token in configured accounts");
        this.queue=new FeedQueue(db,new TransactionTemplate(manager),config,aliases);
        this.planner=new FeedPlanner(queue,publisher);
    }
    private static FeedProperties defaultAccount(FeedProperties p,Environment env){
        if(!p.enabled()||!p.accounts().isEmpty()||env.getProperty("TUSHARE_TOKEN","").isBlank()||
                !p.endpoint().equals(java.net.URI.create("https://api.tushare.pro")))return p;
        var account=new FeedProperties.Account("TUSHARE_TOKEN",p.endpoint(),"default",
                Set.of("stock_basic","daily","adj_factor","trade_cal","suspend_d"),1,30,10000,30,10000,Map.of());
        return new FeedProperties(p.enabled(),p.source(),p.endpoint(),p.allowLocalMock(),p.parallelism(),p.maxAttempts(),
                p.maxResponseBytes(),p.historyYears(),p.historyStart(),p.symbols(),p.minuteLabel(),Map.of("default",account),p.benchmarkSymbols(),p.minuteLabels());
    }
    private String secret(String alias){
        String value=env.getProperty(config.accounts().get(alias).tokenRef());
        return value==null||value.isBlank()?null:value.trim();
    }
    boolean minuteAccountAvailable() {
        return MinutePolling.liveApi(config,queue.enabled)!=null;
    }
    @Override public synchronized void start(){
        if(running||!config.enabled())return;
        if(queue.enabled.isEmpty()){LOG.info("Feed idle: no configured account with a credential");return;}
        queue.bindSource();
        feed=new TuShareFeed(config,mapper,openTelemetry);
        scheduler=new ScheduledThreadPoolExecutor(config.parallelism()+2, r->{
            Thread t=new Thread(r,"market-feed-worker");t.setDaemon(true);return t;
        });
        scheduler.setExecuteExistingDelayedTasksAfterShutdownPolicy(false);
        scheduler.setContinueExistingPeriodicTasksAfterShutdownPolicy(false);
        running=true;
        if (!closeBackfillOnly) {
            scheduler.scheduleWithFixedDelay(()->safe(()->planner.planStockMinutes(LocalDateTime.now(clock))),0,3,TimeUnit.SECONDS);
            scheduler.scheduleWithFixedDelay(()->safe(()->planner.planBackground(LocalDateTime.now(clock))),0,3,TimeUnit.SECONDS);
        }
        for(int i=0;i<config.parallelism();i++){
            final boolean reserve=i==0&&config.parallelism()>2;
            scheduler.schedule(()->work(reserve),1,TimeUnit.SECONDS);
        }
    }
    private void safe(Runnable action) {
        if(!running)return;
        try{action.run();}
        catch(FeedQueue.StaleLease ignored){LOG.debug("Discarded expired feed lease");}
        catch(RuntimeException ex){
            // Provider errors may contain a token. Never log raw response/exception strings.
            LOG.warn("Feed tick failed ({})",ex.getClass().getSimpleName());
        }
    }
    private void work(boolean reserve){
        if(!running)return;
        boolean processed=false;
        try {
            processed=processOne(reserve,LocalDateTime.now(clock),feed);
        } catch(FeedQueue.StaleLease expired) {
            LOG.debug("Discarded expired feed lease");
        } catch(RuntimeException error) {
            LOG.warn("Feed tick failed ({})",error.getClass().getSimpleName());
        }
        // Back off only when no work can be admitted. Each worker has at most one successor.
        if(running) try {
            scheduler.schedule(()->work(reserve),processed?0:1,TimeUnit.SECONDS);
        } catch(RejectedExecutionException stopping) {
            if(running)throw stopping;
        }
    }
    boolean processOne(boolean reserve,LocalDateTime now,TuShareFeed client){
        var lease=queue.claim(!closeBackfillOnly && reserve && FeedTask.isTradingMinute(now.toLocalTime()),
                now,closeBackfillOnly);
        if(lease==null)return false;
        long started = System.nanoTime();
        Span span = telemetry.start(lease);
        String outcome = "error";
        try (var scope = span.makeCurrent()) {
            if (span.isRecording() && span.getSpanContext().isSampled()) {
                queue.attachTrace(lease, span.getSpanContext().getTraceId());
            }
            outcome = collect(lease, now, client, span);
        } catch (FeedQueue.StaleLease expired) {
            outcome = "lease_expired";
            throw expired;
        } finally {
            telemetry.finish(span, lease.task().api(), outcome, started);
        }
        return true;
    }

    private String collect(FeedQueue.Lease lease, LocalDateTime now, TuShareFeed client, Span span) {
        var t=lease.task();
        String stage="provider";
        try{
            String token=secret(lease.alias());if(token==null)throw new TuShareFeed.Fault(TuShareFeed.Failure.TOKEN);
            span.addEvent("provider.request");
            var raw=client.call(t,token);
            span.addEvent("provider.response");
            stage="validation";
            var rows=t.normalize(raw,config.labelFor(t.api()),now);
            span.setAttribute("market.response.rows", (long) rows.size());
            if(t.api().equals("trade_cal") && rows.size()!=t.to().toEpochDay()-t.from().toEpochDay()+1)
                throw new TuShareFeed.Fault(TuShareFeed.Failure.TRANSIENT);
            Runnable guard=()->queue.complete(lease,()->{if(t.minutes()) updateGaps(t,rows);});
            span.addEvent("publication.started");
            stage="publication";
            if(t.marketClose()){
                publisher.publishMarketClose(t.source(),t.api(),t.from(),t.key(),t.round(),rows,guard);
            }else if(DisclosureReceipts.supports(t.api())){
                var receipts = new DisclosureReceipts(queue, mapper, t.api());
                queue.tx.executeWithoutResult(s -> queue.complete(lease, () -> receipts.save(lease, rows)));
            }else if(t.api().equals("stk_mins")){
                // Historical snapshots have an independent temporary lifetime, including after the live epoch expired.
                var packet=new MinuteRecovery(queue,mapper);
                queue.tx.executeWithoutResult(s->queue.complete(lease,()->packet.save(lease,rows)));
            }else if(t.api().equals("suspend_d"))publisher.publishSuspensions(t.source(),t.scope(),t.from(),t.to(),rows,guard);
            else publisher.publish(t.source(),t.api(),rows,guard);
            span.addEvent("publication.committed");
            return "done";
        }catch(FeedQueue.StaleLease e){throw e;}
        catch(TuShareFeed.Fault e){
            span.setAttribute("error.type", e.type.name());
            recordFailure(lease,span,stage,e.detail);
            return e.type==TuShareFeed.Failure.TRUNCATED ? queue.split(lease) : queue.fail(lease,e.type,e.retrySeconds);
        }catch(IllegalArgumentException e){
            span.setAttribute("error.type", "INVALID");
            recordFailure(lease,span,stage,e.getClass().getSimpleName());
            return queue.fail(lease,TuShareFeed.Failure.INVALID,0);
        }catch(RuntimeException e){
            span.setAttribute("error.type", "TRANSIENT");
            String detail=e.getClass().getSimpleName();
            for(Throwable cause=e;cause!=null;cause=cause.getCause()) {
                if(cause instanceof java.sql.SQLException sql && sql.getSQLState()!=null && sql.getSQLState().matches("[0-9A-Z]{5}")) {
                    detail="sqlstate_"+sql.getSQLState(); break;
                }
            }
            recordFailure(lease,span,stage,detail);
            return queue.fail(lease,TuShareFeed.Failure.TRANSIENT,10);
        }
    }
    private void recordFailure(FeedQueue.Lease lease,Span span,String stage,String detail) {
        // Only machine identifiers are retained. Exceptions and upstream messages may contain credentials.
        String safe=detail.matches("[A-Za-z0-9_-]{1,120}") ? detail : "unknown";
        span.setAttribute("market.failure.stage",stage);
        span.setAttribute("market.failure.detail",safe);
        var t=lease.task();
        LOG.warn("Feed failure api={} scope={} day={} attempt={} stage={} detail={}",
                t.api(),t.scope(),t.from(),lease.attempts(),stage,safe);
        queue.db.update("""
            update md.feed_attempt set failure_stage=?,failure_detail=? where job_key=? and generation=? and finished_at is null
            """,stage,safe,t.key(),lease.generation());
    }
    private void updateGaps(FeedTask t,List<Map<String,String>> rows){
        Map<String,Set<LocalTime>> received=new HashMap<>();
        for(var row:rows){
            var end=OffsetDateTime.parse(row.get("minute_end_at")).atZoneSameInstant(FeedTask.SHANGHAI).toLocalDateTime();
            String symbol=row.get("ts_code");
            received.computeIfAbsent(symbol,k->new HashSet<>()).add(end.toLocalTime());
        }
        var bounds=t.slot().split("/");var start=LocalTime.parse(bounds[0]);var stop=LocalTime.parse(bounds[bounds.length-1]);
        List<Object[]> cleared=new ArrayList<>(), missing=new ArrayList<>();
        List<FeedTask> repairs=new ArrayList<>();
        int attempt=t.round().startsWith("miss-")?Integer.parseInt(t.round().substring(5)):0;
        boolean canRepair=!t.api().equals("stk_mins") && MinutePolling.available(config,queue.enabled,"rt_min_daily")
                && attempt<Math.min(3,config.maxAttempts());
        for(String sym:t.scope().split(",")){
            var present=received.getOrDefault(sym,Set.of());
            boolean hasGap=false;
            for(var m=start;!m.isAfter(stop);m=m.plusMinutes(1)){
                if(!FeedTask.isTradingMinute(m)) continue;
                if(present.contains(m)) cleared.add(new Object[]{t.source(),sym,t.from().atTime(m)});
                else {
                    missing.add(new Object[]{t.source(),sym,t.from().atTime(m),"no_closed_quote"});
                    hasGap=true;
                }
            }
            if(hasGap && canRepair) repairs.add(new FeedTask(t.source(),"rt_min_daily",sym,t.from(),t.to(),t.slot(),"miss-"+(attempt+1),26));
        }
        if(!cleared.isEmpty()) queue.db.batchUpdate("delete from md.feed_missing_minute where source=? and symbol=? and minute_end=?",cleared);
        if(!missing.isEmpty()) queue.db.batchUpdate("insert into md.feed_missing_minute values(?,?,?,?) on conflict do nothing",missing);
        if(!repairs.isEmpty()) {
            queue.addAll(repairs);
            queue.db.batchUpdate("update md.feed_job set due_at=greatest(due_at,now()+interval '20 seconds') where job_key=? and state='ready'",
                    repairs.stream().map(job->new Object[]{job.key()}).toList());
        }
    }
    MinutePollingPlan minutePollingPlan(Map<String, Boolean> calendar, Map<String, Integer> listings) {
        return MinutePollingPlan.calculate(config, queue.enabled, closeBackfillOnly, calendar, listings);
    }
    /** Explicit, versioned recovery for a consumer whose prior intraday cursor has expired. */
    public Map<String,Object> requestMinuteRecovery(String symbol,LocalDate from,LocalDate to){
        return new MinuteRecovery(queue,mapper).request(symbol,from,to,LocalDateTime.now(FeedTask.SHANGHAI));
    }
    public Map<String,Object> minuteRecovery(String symbol,LocalDate day){
        return new MinuteRecovery(queue,mapper).read(symbol,day);
    }
    public Map<String,Object> requestCompanyAnnouncements(String symbol, LocalDate from, LocalDate to) {
        return new DisclosureReceipts(queue, mapper, CompanyAnnouncements.API).request(symbol, from, to, Instant.now());
    }
    public Map<String,Object> marketClose(String dataset, LocalDate date, String requestId, boolean submit) {
        var requests = new MarketCloseRequests(queue,mapper);
        return submit ? requests.submit(dataset,date,Instant.now(),requestId) : requests.read(dataset,date,requestId);
    }
    public Map<String,Object> companyAnnouncements(String symbol, LocalDate from, LocalDate to, String requestId) {
        return new DisclosureReceipts(queue, mapper, CompanyAnnouncements.API).read(symbol, from, to, requestId);
    }
    public Map<String,Object> requestAuditDisclosures(String symbol, LocalDate from, LocalDate to) {
        return new DisclosureReceipts(queue, mapper, AuditDisclosures.API).request(symbol, from, to, Instant.now());
    }
    public Map<String,Object> auditDisclosures(String symbol, LocalDate from, LocalDate to, String requestId) {
        return new DisclosureReceipts(queue, mapper, AuditDisclosures.API).read(symbol, from, to, requestId);
    }
    public Map<String,Object> requestDragonDisclosures(String dataset, String symbol, LocalDate day) {
        return new DisclosureReceipts(queue, mapper, dataset).request(symbol, day, day, Instant.now());
    }
    public Map<String,Object> dragonDisclosures(String dataset, String symbol, LocalDate day, String requestId) {
        return new DisclosureReceipts(queue, mapper, dataset).read(symbol, day, day, requestId);
    }
    @Override public boolean isRunning(){return running;}
    @Override public int getPhase(){return Integer.MAX_VALUE-10;}
    @Override public synchronized void stop(){
        if(!running)return;
        running=false;scheduler.shutdown();
        try{if(!scheduler.awaitTermination(25,TimeUnit.SECONDS))scheduler.shutdownNow();}
        catch(InterruptedException e){scheduler.shutdownNow();Thread.currentThread().interrupt();}
        finally{feed.close();}
    }
}

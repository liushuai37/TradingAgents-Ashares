package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.migration.V1__Sharded_market_facts;
import cn.tradingagents.marketdata.store.MarketPublisher;
import cn.tradingagents.marketdata.telemetry.JvmProcessMetrics;
import com.fasterxml.jackson.databind.*;
import io.opentelemetry.sdk.autoconfigure.AutoConfiguredOpenTelemetrySdk;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.*;
import org.springframework.mock.env.MockEnvironment;
import reactor.core.publisher.Mono;
import reactor.netty.DisposableServer;
import reactor.netty.http.server.HttpServer;
import static org.junit.jupiter.api.Assertions.*;

@EnabledIfEnvironmentVariable(named="MARKET_FEED_TEST_URL",matches=".+")
class FeedPostgresTest {
    static final LocalDate D=LocalDate.of(2026,11,30);
    static final ObjectMapper mapper=new ObjectMapper();
    static JdbcTemplate db;
    static DataSourceTransactionManager manager;
    static MarketPublisher publisher;
    static DisposableServer upstream;
    static reactor.netty.resources.LoopResources mockLoops;
    static final AtomicInteger active=new AtomicInteger(),peak=new AtomicInteger();
    static final Set<String> seen=ConcurrentHashMap.newKeySet();

    @BeforeAll static void setup() throws Exception {
        var ds=new DriverManagerDataSource(System.getenv("MARKET_FEED_TEST_URL"),
                System.getenv("MARKET_FEED_TEST_USER"),System.getenv("MARKET_FEED_TEST_PASSWORD"));
        Flyway.configure().dataSource(ds).locations("classpath:db").table("marketdata_schema_history")
                .javaMigrations(new V1__Sharded_market_facts()).load().migrate();
        db=new JdbcTemplate(ds);
        manager=new DataSourceTransactionManager(ds);
        publisher=new MarketPublisher(db,mapper,manager);
        mockLoops=reactor.netty.resources.LoopResources.create("feed-test-upstream",2,true);
        upstream=HttpServer.create().runOn(mockLoops).host("127.0.0.1").port(0).route(r->r.post("/",(req,res)->{
            return req.receive().aggregate().asString().flatMap(body->{
                try {
                    var request=mapper.readTree(body);
                    seen.add(request.get("token").asText());
                    var api=request.get("api_name").asText();
                    var params=request.get("params");
                    var symbol=params.path("ts_code").asText();
                    if(symbol.equals("600008.SH")&&request.get("token").asText().equals("mock-a"))
                        return res.status(403).send().then();
                    if(symbol.equals("600009.SH"))
                        return res.status(429).header("Retry-After","30").send().then();
                    var fields=List.of(request.get("fields").asText().split(","));
                    List<List<Object>> items=new ArrayList<>();
                    if(api.equals("trade_cal")){
                        LocalDate first=LocalDate.parse(params.get("start_date").asText(),FeedTask.BASIC);
                        LocalDate last=LocalDate.parse(params.get("end_date").asText(),FeedTask.BASIC);
                        for(var d=first;!d.isAfter(last);d=d.plusDays(1)){
                            Map<String,Object> v=Map.of("exchange",params.get("exchange").asText(),"cal_date",d.format(FeedTask.BASIC),"is_open","0");
                            items.add(fields.stream().map(v::get).toList());
                        }
                    }else if(MarketCloseRequests.DATASETS.contains(api) && params.has("trade_date") && !params.has("ts_code")){
                        if(params.size()!=1) throw new IllegalArgumentException("Unexpected close scope");
                        String date=params.get("trade_date").asText();
                        if(date.equals("19980105"))
                            return res.sendString(Mono.just("{\"code\":504,\"msg\":\"sensitive provider message\",\"data\":null}")).then();
                        if(api.equals("stk_limit")) return res.sendString(Mono.just(mapper.writeValueAsString(
                                Map.of("code",0,"data",Map.of("fields",fields,"items",items,"has_more",true))))).then();
                        if(api.equals("daily")) for(String code:List.of("603112.SH","900901.SH","603113.SH")){
                            Map<String,Object> prices=Map.of("ts_code",code,"trade_date",date,"open",3,"high",4,"low",2,
                                    "close",3,"pre_close",2,"amount",30,"vol",10);
                            items.add(fields.stream().map(prices::get).toList());
                        }
                    }else if(DragonDisclosures.supports(api)){
                        if (!params.has("trade_date") || params.has("start_date")) throw new IllegalArgumentException("wrong day selector");
                        if (symbol.equals("601398.SH")) {
                            Map<String,Object> row=Map.of("ts_code",symbol,"trade_date",params.get("trade_date").asText(),
                                    "reason","样例原因","side","0","exalter","机构专用","buy","200","net_amount","15");
                            items.add(fields.stream().map(row::get).toList());
                            if (api.equals("top_inst")) items.add(fields.stream().map(row::get).toList());
                        }
                    }else if(api.equals(CompanyAnnouncements.API)){
                        if (!params.path("start_date").asText().equals("20261101") ||
                                !params.path("end_date").asText().equals("20261130"))
                            throw new IllegalArgumentException("Unexpected announcement range");
                        fields = List.of("ann_date","ts_code","name","title","url");
                        if (symbol.equals("601398.SH")) {
                            items.add(List.of("20261130",symbol,"工商银行","样例公告","https://example.com/notice/1"));
                        }
                        if (symbol.equals("600001.SH")) {
                            var truncated = Map.of("code",0,"data",Map.of("fields",fields,"items",items,"has_more",true));
                            return res.sendString(Mono.just(mapper.writeValueAsString(truncated))).then();
                        }
                    }else if(api.equals("fina_audit")){
                        if(symbol.equals("601398.SH")){
                            Map<String,Object> row=Map.of("ts_code",symbol,"ann_date","20261020","end_date","20260630",
                                    "audit_result","无法表示意见","audit_agency","测试事务所");
                            items.add(fields.stream().map(row::get).toList());
                            items.add(fields.stream().map(row::get).toList());
                        }
                    }else if(!api.equals("stock_basic")&&!api.equals("suspend_d")){
                        Map<String,Object> values=Map.of("ts_code",symbol,"trade_date","20261130","trade_time","2026-11-30 09:31:00",
                                "open",3,"high",4,"low",2,"close",3,"vol",10,"amount",30);
                        items.add(fields.stream().map(values::get).toList());
                    }
                    var json=mapper.writeValueAsString(Map.of("code",0,"data",Map.of("fields",fields,"items",items)));
                    peak.accumulateAndGet(active.incrementAndGet(),Math::max);
                    return Mono.delay(Duration.ofMillis(400)).flatMap(n->res.sendString(Mono.just(json)).then()).doFinally(n->active.decrementAndGet());
                }catch(Exception e){return Mono.error(e);}
            });
        })).bindNow();
    }
    @AfterAll static void stop(){if(upstream!=null)upstream.disposeNow();if(mockLoops!=null)mockLoops.disposeLater().block();}

    record Fixture(FeedQueue queue,FeedScheduler scheduler,FeedProperties config,TuShareFeed client) implements AutoCloseable{
        public void close(){client.close();}
    }
    Fixture fixture(int groupBudget){
        return fixture(groupBudget,upstream.port());
    }
    Fixture fixture(int groupBudget,int port){
        return fixture(groupBudget,port,D);
    }
    Fixture fixture(int groupBudget,int port,LocalDate historyStart){
        return fixture(groupBudget,port,historyStart,List.of("601398.SH"));
    }
    Fixture fixture(int groupBudget,int port,LocalDate historyStart,List<String> symbols){
        String id="mock-"+UUID.randomUUID().toString().substring(0,8);
        var endpoint=URI.create("http://127.0.0.1:"+port);
        Set<String> apis=FeedTask.FIELDS.keySet();
        var a=new FeedProperties.Account("MOCK_A",endpoint,id,apis,1,20,100,groupBudget,100,Map.of());
        var b=new FeedProperties.Account("MOCK_B",endpoint,id,apis,1,20,100,groupBudget,100,Map.of());
        var aliases=Map.of(id+"a",a,id+"b",b);
        var config=new FeedProperties(true,id,endpoint,true,3,4,1048576,3,historyStart,symbols,"end",aliases,List.of(),Map.of());
        var env=new MockEnvironment().withProperty("MOCK_A","mock-a").withProperty("MOCK_B","mock-b");
        return new Fixture(new FeedQueue(db,new org.springframework.transaction.support.TransactionTemplate(manager),config,
                aliases.keySet().stream().sorted().toList()),new FeedScheduler(config,publisher,db,manager,mapper,env,
                        io.opentelemetry.api.OpenTelemetry.noop()),
                config,new TuShareFeed(config,mapper));
    }
    @Test void configuredIndustryMembershipsProceedWhileDirectoryJobsArePending() {
        try(var f=fixture(10)) {
            var planner=new FeedPlanner(f.queue,publisher);
            planner.plan(D.atTime(19,0));
            planner.plan(D.atTime(19,1));
            assertTrue(db.queryForObject("select count(*) from md.feed_job where source=? and api='stock_basic' and state<>'done'",
                    Integer.class,f.config.source())>0);
            assertEquals(List.of("N","Y"), db.queryForList("""
                    select slot from md.feed_job where source=? and api='index_member_all' and scope='601398.SH' order by slot
                    """,String.class,f.config.source()));
        }
    }
    @Test void closePacketUsesSameQueueFiltersDirectoryPreservesConflictsAndPinsReceiptTime() {
        try(var f=fixture(18)){
            String source=f.config.source(),symbol="603112.SH";
            LocalDate day=D.minusMonths(1);
            Instant now=day.atTime(17,0).atZone(FeedTask.SHANGHAI).toInstant();
            var requests=new MarketCloseRequests(f.queue,mapper);
            publisher.publish(source,"stock_basic",List.of(Map.of("ts_code",symbol,"list_date","20000101","exchange","SSE","list_status","L")));
            publisher.publish(source,"daily",List.of(Map.of("ts_code",symbol,"trade_date",day.toString(),"open","3","high","4",
                    "low","2","close","3","ah_vol","5")));
            var first=requests.submit("daily",day,now);
            String id=(String)first.get("requestId");
            assertEquals(first,requests.submit("daily",day,now));
            assertEquals("queued",first.get("state"));
            f.scheduler.processOne(false,D.atTime(18,0),f.client);
            var result=requests.read("daily",day,id);
            assertEquals("complete",result.get("state"),result.toString());
            assertEquals(3,result.get("receivedRows")); assertEquals(1,result.get("rowCount"));
            assertEquals(2,result.get("excludedRows"));
            var sh=((JsonNode)result.get("venueCounts")).get("SH");
            assertEquals(1,sh.get("unmatched").asInt()); assertFalse(sh.get("catalogVerified").asBoolean());
            var merged=db.queryForObject("select canonical::text from md.fact_head where dataset='daily' and symbol=? and trade_date=?",
                    String.class,symbol,day);
            assertTrue(merged.contains("ah_vol") && merged.contains("pre_close"));
            assertEquals(0,db.queryForObject("select count(*) from md.fact_head where dataset='daily' and symbol in ('900901.SH','603113.SH') and trade_date=?",Integer.class,day));
            var next=requests.submit("daily",day,now.plusSeconds(3600));
            f.scheduler.processOne(false,D.atTime(18,2),f.client);
            var again=requests.read("daily",day,(String)next.get("requestId"));
            assertEquals(result.get("dataVersion"),again.get("dataVersion"));
            assertTrue(Instant.parse((String)again.get("availableAt")).isAfter(Instant.parse((String)result.get("availableAt"))));
            // Another source already published a conflicting close. Preserve its fact and the previous receipt.
            publisher.publish(source,"daily",List.of(Map.of("ts_code",symbol,"trade_date",day.toString(),"open","3","high","4","low","2","close","4")));
            requests.submit("daily",day,now.plusSeconds(7200));
            f.scheduler.processOne(false,D.atTime(18,3),f.client);
            assertEquals("failed",requests.read("daily",day,null).get("state"));
            assertEquals(result,requests.read("daily",day,id));
            assertEquals("4",db.queryForObject("select canonical->>'close' from md.fact_head where dataset='daily' and symbol=? and trade_date=?",
                    String.class,symbol,day));
            requests.submit("stk_limit",day,now);
            f.scheduler.processOne(false,D.atTime(18,4),f.client);
            assertEquals("truncated_unsplittable",requests.read("stk_limit",day,null).get("reason"));
            requests.submit("suspend_d",day,now);
            f.scheduler.processOne(false,D.atTime(18,5),f.client);
            var empty=requests.read("suspend_d",day,null);
            assertEquals("complete",empty.get("state")); assertEquals(0,empty.get("rowCount"));
        }
    }

    @Test void closeBackfillWorkerLeavesOrdinaryAndPreexistingJobsQueued() {
        try(var f=fixture(10)) {
            var normal=new FeedTask(f.config.source(),"daily","601398.SH",D,D,"","eod",1);
            f.queue.add(normal);
            assertNull(f.queue.claim(false,D,true));
            var batch=new MarketCloseRequests(f.queue,mapper);
            batch.submit("daily",D,D.atTime(17,0).atZone(FeedTask.SHANGHAI).toInstant());
            var lease=f.queue.claim(false,D,true);
            assertNotNull(lease); assertTrue(lease.task().marketClose());
            assertEquals("ready",db.queryForObject("select state from md.feed_job where job_key=?",String.class,normal.key()));
            assertNull(f.queue.claim(false,D)); // A normal worker cannot overtake the multi-stock response.
            f.queue.fail(lease,TuShareFeed.Failure.INVALID,0);
            assertEquals(normal,f.queue.claim(false,D).task());
        }
    }
    @Test void directoryProofUsesActualListingPacketsAndIgnoresStaleDatabaseMembers() {
        try(var f=fixture(40)) {
            LocalDate day=D.minusMonths(3);
            var source=f.config.source();
            var requests=new MarketCloseRequests(f.queue,mapper);
            var listing=Map.of("ts_code","920601.BJ","list_date","20200101","exchange","BSE","list_status","L");
            for(int round=0;round<=1;round++) {
                var snapshot=day.plusDays(round);
                for(String status:List.of("L","P","D")) {
                    var task=new FeedTask(source,"stock_basic","BSE:"+status,snapshot,snapshot,"",snapshot.toString(),8);
                    f.queue.add(task);
                    var lease=f.queue.claim(false,D);
                    assertEquals(task,lease.task());
                    publisher.publish(source,"stock_basic",round==0 && status.equals("L") ? List.of(listing) : List.of(),
                            ()->f.queue.complete(lease,()->{}));
                }
                var now=snapshot.atTime(17,0).atZone(FeedTask.SHANGHAI).toInstant();
                var request=requests.submit("suspend_d",day,now);
                f.scheduler.processOne(false,D.atTime(18,0),f.client);
                var result=requests.read("suspend_d",day,(String)request.get("requestId"));
                assertEquals("complete",result.get("state"));
                var bj=((JsonNode)result.get("venueCounts")).get("BJ");
                assertTrue(bj.get("listed").asInt()>=1);
                assertEquals(round==0,bj.get("catalogVerified").asBoolean());
            }
        }
    }
    @Test void fullMarketPlannerUsesTheLatestClosedSessionAndReusesOperatorRequestsAfterRestart() {
        LocalDate day=LocalDate.of(2000,1,3), prior=day.minusDays(3);
        try(var f=fixture(40,upstream.port(),prior,List.of("*"))) {
            publisher.publish(f.config.source(),"trade_cal",List.of(
                Map.of("exchange","SSE","cal_date",prior.toString(),"is_open","1"),
                Map.of("exchange","SSE","cal_date",day.toString(),"is_open","1"),
                Map.of("exchange","SSE","cal_date",day.plusDays(1).toString(),"is_open","0")));
            var planner=new FeedPlanner(f.queue,publisher);
            planner.plan(day.atTime(16,4));
            String count="select count(*) from md.feed_job where source=? and scope='A_SHARES' and from_day=?";
            assertEquals(3,db.queryForObject(count,Integer.class,f.config.source(),prior));
            assertEquals(0,db.queryForObject(count,Integer.class,f.config.source(),day));
            var requests=new MarketCloseRequests(f.queue,mapper);
            var manual=requests.submit("daily",day,day.atTime(18,0).atZone(FeedTask.SHANGHAI).toInstant());
            planner.plan(day.atTime(18,1));
            new FeedPlanner(f.queue,publisher).plan(day.plusDays(1).atTime(17,0));
            assertEquals(3,db.queryForObject(count,Integer.class,f.config.source(),day));
            assertEquals(0,db.queryForObject(count,Integer.class,f.config.source(),day.plusDays(1)));
            assertEquals(manual,requests.read("daily",day,null));
            // An operator in another UTC hour joins an already queued scheduled close.
            var scheduled=requests.read("suspend_d",day,null);
            assertEquals(scheduled,requests.submit("suspend_d",day,day.atTime(20,0).atZone(FeedTask.SHANGHAI).toInstant()));
        }
    }
    @Test void diagnoseAndRetryTransientCloseWithoutMutatingOldResult() {
        try(var f=fixture(25)){
            var q=new MarketCloseRequests(f.queue,mapper);
            var day=LocalDate.of(1998,1,5);
            var now=day.atTime(17,0).atZone(FeedTask.SHANGHAI).toInstant();
            String parent=(String)q.submit("daily",day,now).get("requestId");
            assertThrows(IllegalArgumentException.class,()->q.submit("daily",day,now,parent));
            for(int n=0;n<f.config.maxAttempts();n++) {
                db.update("update md.feed_job set due_at=now() where source=? and state='ready'",f.config.source());
                f.scheduler.processOne(false,D.atTime(18,0),f.client);
            }
            var failed=q.read("daily",day,parent);
            assertEquals("failed",failed.get("state"));
            assertEquals("transient",failed.get("reason"));
            assertEquals("provider",failed.get("failureStage"));
            assertEquals("provider_code_504",failed.get("failureDetail"));
            assertFalse(failed.toString().contains("sensitive"));
            assertThrows(IllegalArgumentException.class,()->q.submit("suspend_d",day,now,parent));
            assertThrows(IllegalArgumentException.class,()->q.submit("daily",day.minusDays(1),now,parent));
            var retry=q.submit("daily",day,now,parent);
            assertEquals("queued",retry.get("state")); assertNotEquals(parent,retry.get("requestId"));
            assertEquals(retry,q.submit("daily",day,now,parent));
            assertEquals(failed,q.read("daily",day,parent));
        }
    }
    @Test void auditReceiptsRetainEmptyResultsAndPinIndependentHourlyRequests() {
        try(var f=fixture(10)){
            var audits = new DisclosureReceipts(f.queue, mapper, AuditDisclosures.API);
            LocalDate first = D.minusMonths(3);
            Instant initial = D.atTime(14,5).atZone(FeedTask.SHANGHAI).toInstant();
            String symbol = "601398.SH";
            assertEquals("not_requested", audits.read(symbol,first,D,null).get("state"));
            var pending = audits.request(symbol,first,D,initial);
            String key = (String)pending.get("requestId");
            assertEquals("queued",pending.get("state"));
            assertEquals(pending,audits.request(symbol,first,D,initial.plusSeconds(120)));
            f.scheduler.processOne(false,D.atTime(14,15),f.client);
            var received=audits.read(symbol,first,D,key);
            assertEquals("complete",received.get("state"));
            JsonNode rows=(JsonNode)received.get("rows");
            assertEquals(1,rows.size());
            assertTrue(rows.get(0).get("audit_fees").isNull());
            assertEquals("无法表示意见",rows.get(0).get("audit_result").asText());
            var second=audits.request(symbol,first,D,initial.plusSeconds(3600));
            assertNotEquals(key,second.get("requestId"));
            assertEquals(received,audits.read(symbol,first,D,key));
            f.scheduler.processOne(false,D.atTime(15,15),f.client);
            assertEquals(received.get("dataVersion"),audits.read(symbol,first,D,null).get("dataVersion"));
            var empty=audits.request("000001.SZ",first,D,initial);
            f.scheduler.processOne(false,D.atTime(15,16),f.client);
            var result=audits.read("000001.SZ",first,D,(String)empty.get("requestId"));
            assertEquals("complete",result.get("state"));
            assertEquals(0,((JsonNode)result.get("rows")).size());
            assertNotNull(result.get("availableAt"));
        }
    }

    @Test void companyAnnouncementsPinCompleteResponsesAndRefuseTruncatedPages(){
        try(var f=fixture(10)){
            Instant now=D.atTime(18,20).atZone(FeedTask.SHANGHAI).toInstant();
            LocalDate first=D.withDayOfMonth(1);
            var archive=new DisclosureReceipts(f.queue,mapper,CompanyAnnouncements.API);
            for (String symbol:List.of("601398.SH","000001.SZ","600001.SH")) {
                var pending=archive.request(symbol,first,D,now);
                String id=(String) pending.get("requestId");
                assertEquals("anns-20261130T10",id);
                assertEquals("queued",pending.get("state"));
                assertEquals(pending, archive.request(symbol,first,D,now.plusSeconds(60)));
                f.scheduler.processOne(false,D.atTime(18,25),f.client);
                var receipt=f.scheduler.companyAnnouncements(symbol,first,D,id);
                if (symbol.equals("600001.SH")) {
                    assertEquals("failed",receipt.get("state"));
                    assertFalse(receipt.containsKey("dataVersion"));
                    assertFalse(receipt.containsKey("rows"));
                } else {
                    assertEquals("complete",receipt.get("state"));
                    assertNotNull(receipt.get("availableAt"));
                    JsonNode rows=(JsonNode)receipt.get("rows");
                    assertEquals(symbol.equals("601398.SH")?1:0,rows.size());
                    if (!rows.isEmpty()) assertTrue(rows.get(0).get("rec_time").isNull());
                    assertEquals(receipt,archive.request(symbol,first,D,now));
                }
            }
        }
    }

    @Test void dragonDayArchivesSeparateDatasetsAndPreservesAnonymousSeatRows(){
        try(var f=fixture(10)){
            var now = D.atTime(18,20).atZone(FeedTask.SHANGHAI).toInstant();
            String symbol="601398.SH";
            for(String dataset:List.of("top_list","top_inst")){
                var archive=new DisclosureReceipts(f.queue,mapper,dataset);
                assertThrows(IllegalArgumentException.class, () -> archive.request(symbol,D,D,now.minusSeconds(3600)));
                var pending=archive.request(symbol,D,D,now);
                String id=(String)pending.get("requestId");
                f.scheduler.processOne(false,D.atTime(18,25),f.client);
                var receipt=archive.read(symbol,D,D,id);
                assertEquals("complete",receipt.get("state"));
                assertEquals(dataset,receipt.get("dataset"));
                assertEquals(dataset.equals("top_list")?1:2,((JsonNode)receipt.get("rows")).size());
                assertEquals(receipt,archive.request(symbol,D,D,now));
                var empty=archive.request("000001.SZ",D,D,now);
                f.scheduler.processOne(false,D.atTime(18,26),f.client);
                assertEquals(0,((JsonNode)archive.read("000001.SZ",D,D,(String)empty.get("requestId")).get("rows")).size());
            }
        }
    }

    @Test void parallelAccountsPublishAtomicallyWithSharedQuota() throws Exception{
        try(var f=fixture(2)){
            var q=f.queue();
            for(String sym:List.of("600003.SH","600004.SH","600005.SH"))
                q.add(new FeedTask(f.config.source(),"daily",sym,D,D,"","intake",1));
            peak.set(0);seen.clear();
            var pool=Executors.newFixedThreadPool(2);
            try{
                var tasks=List.<Callable<Boolean>>of(()->{f.scheduler.processOne(false,D.atTime(16,0),f.client);return true;},
                        ()->{f.scheduler.processOne(false,D.atTime(16,0),f.client);return true;});
                for(var result:pool.invokeAll(tasks))assertTrue(result.get());
            }finally{pool.shutdownNow();}
            assertEquals(2,peak.get());assertEquals(Set.of("mock-a","mock-b"),seen);
            assertNull(q.claim(false),"shared quota counts both accounts");
            assertEquals(2,db.queryForObject("""
                select count(*) from md.source_batch b join md.feed_attempt a on b.feed_attempt_id=a.attempt_id
                join md.feed_job j using(job_key) where j.source=? and j.state='done' and a.outcome='ok'
                """,Integer.class,f.config.source()));
        }
    }
    @Test void expiredGenerationIsFencedAndHistoricalPacketNeverRepopulatesLiveArchive(){
        try(var f=fixture(20)){
            var q=f.queue();
            var task=new FeedTask(f.config.source(),"daily","600006.SH",D,D,"","lease",1);
            q.add(task);var first=q.claim(false);assertNotNull(first);
            db.update("update md.feed_job set lease_until=now()-interval '2 seconds' where job_key=?",task.key());
            var second=q.claim(false);assertNotNull(second);assertTrue(second.generation()>first.generation());
            assertThrows(FeedQueue.StaleLease.class,()->q.tx.executeWithoutResult(s->q.complete(first,()->{})));
            q.tx.executeWithoutResult(s->q.complete(second,()->{}));
            assertEquals("lease_expired",db.queryForObject("select outcome from md.feed_attempt where job_key=? and generation=?",
                    String.class,task.key(),first.generation()));
            publisher.publish(f.config.source(),"trade_cal",List.of(Map.of("exchange","SSE","cal_date","20261130","is_open","1")));
            var requested=f.scheduler.requestMinuteRecovery("601398.SH",D,D);
            assertEquals("queued",requested.get("state"));
            assertEquals("queued",f.scheduler.requestMinuteRecovery("601398.SH",D,D).get("state"));
            f.scheduler.processOne(false,D.atTime(16,0),f.client);
            var packet=f.scheduler.minuteRecovery("601398.SH",D);
            assertEquals("partial",packet.get("state"));assertEquals(1,packet.get("count"));assertEquals(64,packet.get("sha256").toString().length());
            assertEquals("3",((JsonNode)packet.get("rows")).get(0).get("close").asText());
            assertEquals(0,db.queryForObject("select count(*) from md.source_batch where source=? and endpoint='stk_mins'",Integer.class,f.config.source()));
            db.update("update md.feed_minute_recovery set expires_at=now()-interval '1 second' where source=?",f.config.source());
            assertEquals("expired",f.scheduler.minuteRecovery("601398.SH",D).get("state"));
            assertEquals("queued",f.scheduler.requestMinuteRecovery("601398.SH",D,D).get("state"));
        }
    }
    @Test void deniedPermissionFailsOverButRateLimitCoolsEveryAccountInTheGroup(){
        try(var f=fixture(20)){
            var q=f.queue;
            var denied=new FeedTask(f.config.source(),"daily","600008.SH",D,D,"","denied",1);
            q.add(denied);f.scheduler.processOne(false,D.atTime(16,0),f.client);
            assertEquals("PERMISSION",db.queryForObject("select reason from md.feed_job where job_key=?",String.class,denied.key()));
            db.update("update md.feed_job set due_at=now() where job_key=?",denied.key());
            f.scheduler.processOne(false,D.atTime(16,0),f.client);
            assertEquals("done",db.queryForObject("select state from md.feed_job where job_key=?",String.class,denied.key()));
            assertEquals(2,db.queryForObject("select count(distinct account_alias) from md.feed_attempt where job_key=?",Integer.class,denied.key()));
            var limited=new FeedTask(f.config.source(),"daily","600009.SH",D,D,"","limited",1);
            q.add(limited);f.scheduler.processOne(false,D.atTime(16,0),f.client);
            assertEquals("RATE",db.queryForObject("select reason from md.feed_job where job_key=?",String.class,limited.key()));
            q.add(new FeedTask(f.config.source(),"adj_factor","600001.SH",D,D,"","also-cooled",1));
            assertNull(q.claim(false));
            assertEquals(1,db.queryForObject("""
                select count(*) from md.feed_cooldown where domain=? and until_at>now()+interval '20 seconds'
                """,Integer.class,"group:"+f.config.source()));
        }
    }
    @Test @EnabledIfEnvironmentVariable(named="MARKET_FEED_TEST_SNAPSHOT",matches=".+")
    void frozenIcbcRowsRoundTripThroughTwoAccountsWithOriginalDigest() throws Exception {
        var snapshot=mapper.readTree(java.nio.file.Path.of(System.getenv("MARKET_FEED_TEST_SNAPSHOT")).toFile());
        var payload=(com.fasterxml.jackson.databind.node.ObjectNode)snapshot.required("payload");
        var tables=payload.required("tables");
        var accounts=ConcurrentHashMap.<String>newKeySet();
        var overlap=new AtomicInteger();var maximum=new AtomicInteger();
        var upstreamFrozen=HttpServer.create().runOn(mockLoops).host("127.0.0.1").port(0).route(routes->
            routes.post("/",(req,res)->req.receive().aggregate().asString().flatMap(body->{
                try{
                    var request=mapper.readTree(body);var params=request.required("params");
                    String api=request.required("api_name").asText();var records=tables.required(api);
                    accounts.add(request.required("token").asText());
                    String lower=params.required("start_date").asText(),upper=params.required("end_date").asText();
                    var fields=new ArrayList<String>();records.get(0).fieldNames().forEachRemaining(fields::add);
                    var items=new ArrayList<List<String>>();
                    for(var r:records){
                        String date=r.required(api.equals("trade_cal")?"cal_date":"trade_date").asText();
                        if(date.compareTo(lower)>=0 && date.compareTo(upper)<=0)
                            items.add(fields.stream().map(field->r.required(field).textValue()).toList());
                    }
                    var response=mapper.writeValueAsString(Map.of("code",0,"data",Map.of("fields",fields,"items",items)));
                    maximum.accumulateAndGet(overlap.incrementAndGet(),Math::max);
                    return Mono.delay(Duration.ofMillis(450)).flatMap(n->res.sendString(Mono.just(response)).then())
                            .doFinally(n->overlap.decrementAndGet());
                }catch(Exception e){return Mono.error(e);}
            }))).bindNow();
        try(var f=fixture(20,upstreamFrozen.port())){
            var start=LocalDate.of(2006,10,27);var end=LocalDate.of(2026,12,2);var split=LocalDate.of(2016,12,31);
            var pool=Executors.newFixedThreadPool(2);
            try{
                for(String api:List.of("daily","adj_factor","suspend_d","trade_cal")){
                    String scope=api.equals("trade_cal")?"SSE":"601398.SH";
                    f.queue.add(new FeedTask(f.config.source(),api,scope,start,split,"","freeze",1));
                    f.queue.add(new FeedTask(f.config.source(),api,scope,split.plusDays(1),end,"","freeze",1));
                    Callable<Boolean> worker=()->{f.scheduler.processOne(false,end.atTime(16,0),f.client);return true;};
                    for(var future:pool.invokeAll(List.of(worker,worker)))assertTrue(future.get());
                }
            }finally{pool.shutdownNow();}
            assertEquals(Set.of("mock-a","mock-b"),accounts);
            assertEquals(2,maximum.get());
            var actual=payload.deepCopy();var restored=actual.putObject("tables");
            for(String api:List.of("daily","adj_factor","suspend_d","trade_cal")){
                var batches=db.query("""
                    select b.payload_gzip from md.source_batch b join md.feed_attempt a on a.attempt_id=b.feed_attempt_id
                    join md.feed_job j using(job_key) where j.source=? and j.api=? and j.state='done' order by j.from_day
                    """,(r,i)->r.getBytes(1),f.config.source(),api);
                assertEquals(2,batches.size(),api);
                var rows=restored.putArray(api);
                for(byte[] batch:batches)try(var zip=new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(batch))){
                    mapper.readTree(zip).forEach(rows::add);
                }
                assertEquals(tables.required(api).size(),rows.size(),api);
            }
            assertEquals(4863,restored.required("daily").size());
            byte[] bytes=mapper.writer().with(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
                    .writeValueAsBytes(mapper.convertValue(actual,Object.class));
            String checksum=HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(bytes));
            assertEquals("63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27",checksum);
        } finally {upstreamFrozen.disposeNow();}
    }
    @Test void minuteClaimsPrioritizeFreshQuotesAndRepairExpiredLatestWithoutChargingTokens(){
        try(var f=fixture(20)){
            var q=f.queue;
            String source=f.config.source(), stock="601398.SH";
            var expired=new FeedTask(source,"rt_min",stock,D,D,"09:31","closed",1);
            var current=new FeedTask(source,"rt_min",stock,D,D,"09:32","closed",1);
            q.add(expired);
            q.add(current);
            var now=D.atTime(9,32,4);
            var first=q.claim(false,now,false);
            assertEquals(current,first.task());
            q.tx.executeWithoutResult(s->q.complete(first,()->{}));
            q.claim(false,now,false);
            assertEquals("live_window_elapsed",db.queryForObject("select reason from md.feed_job where job_key=?",String.class,expired.key()));
            assertEquals(0,db.queryForObject("select count(*) from md.feed_attempt where job_key=?",Integer.class,expired.key()));
            var recovered=q.claim(false,now,false);
            assertEquals("rt_min_daily",recovered.task().api());
            assertEquals("09:31/09:31",recovered.task().slot());
        }
    }
    @Test void cooledLatestEndpointDoesNotIdleAnotherAuthorizedEndpoint(){
        try(var f=fixture(20)){
            var q=f.queue;
            String source=f.config.source(), stock="601398.SH";
            q.enabled.forEach(name->db.update("insert into md.feed_cooldown values(?,now()+interval '1 minute','RATE')",
                    "api:"+name+":rt_min"));
            var fresh=new FeedTask(source,"rt_min",stock,D,D,"10:00","closed",1);
            var daily=new FeedTask(source,"daily",stock,D,D,"","eod",25);
            q.addAll(List.of(fresh,daily));
            assertEquals(daily,q.claim(false,D.atTime(10,0,4),false).task());
            assertEquals(0,db.queryForObject("select attempts from md.feed_job where job_key=?",Integer.class,fresh.key()));
        }
    }
    @Test void cumulativeOnlyPlannerUsesActualEntitlementAndSkipsLunchAcrossRestart(){
        try(var f=fixture(20)){
            String source=f.config.source();
            var account=new FeedProperties.Account("MOCK_A",f.config.endpoint(),source,Set.of("rt_min_daily"),
                    1,20,100,20,100,Map.of());
            var config=new FeedProperties(true,source,f.config.endpoint(),true,3,4,1048576,3,D,
                    List.of("601398.SH"),"end",Map.of("only",account),List.of(),Map.of());
            var q=new FeedQueue(db,f.queue.tx,config,List.of("only"));
            assertNull(MinutePolling.liveApi(config,List.of()));
            publisher.publish(source,"stock_basic",List.of(Map.of("ts_code","601398.SH","name","ICBC",
                    "exchange","SSE","list_status","L","list_date","20061027")));
            publisher.publish(source,"trade_cal",List.of(Map.of("exchange","SSE","cal_date","20261130","is_open","1")));
            var morning=new FeedPlanner(q,publisher);
            morning.planStockMinutes(D.atStartOfDay());
            assertEquals(0,db.queryForObject("select count(*) from md.feed_minute_clock where source=?",Integer.class,source));
            morning.planStockMinutes(D.atTime(11,30,3));
            var restarted=new FeedPlanner(q,publisher);
            restarted.planStockMinutes(D.atTime(13,1,1));
            restarted.planStockMinutes(D.atTime(13,1,2));
            restarted.planStockMinutes(D.atTime(13,1,5));
            assertEquals(List.of("11:30","13:01"),db.queryForList("""
                    select slot from md.feed_job where source=? and api='rt_min_daily' and priority=1 order by slot
                    """,String.class,source));
            assertEquals(List.of("09:31/11:29"),db.queryForList("select slot from md.feed_job where source=? and round='gap'",String.class,source));
            assertEquals(0,db.queryForObject("select count(*) from md.feed_job where source=? and api='rt_min'",Integer.class,source));
        }
    }
    @Test void plannerQueuesOnlyClosedMinutesAndFormalDayDataIdempotently(){
        try(var f=fixture(20)){
            var q=f.queue;
            var planner=new FeedPlanner(q,publisher);
            publisher.publish(f.config.source(),"stock_basic",List.of(Map.of("ts_code","601398.SH","name","ICBC",
                    "exchange","SSE","list_status","L","list_date","20061027")));
            publisher.publish(f.config.source(),"trade_cal",List.of(Map.of("exchange","SSE","cal_date","20261130","is_open","1"),
                    Map.of("exchange","SSE","cal_date","20261201","is_open","0")));
            planner.plan(D.atTime(9,33,4));
            planner.plan(D.atTime(9,33,5));
            assertEquals(List.of("09:33"),db.queryForList("select slot from md.feed_job where source=? and api='rt_min'",
                    String.class,f.config.source()));
            assertEquals(List.of("09:31/09:32"),db.queryForList("select slot from md.feed_job where source=? and api='rt_min_daily'",
                    String.class,f.config.source()));
            planner.plan(D.atTime(16,4,59));
            assertEquals(0,db.queryForObject("select count(*) from md.feed_job where source=? and round='eod'",
                    Integer.class,f.config.source()));
            planner.plan(D.atTime(16,5));
            assertEquals(3,db.queryForObject("""
                select count(*) from md.feed_job where source=? and api in ('daily','adj_factor','suspend_d')
                and from_day=? and to_day=? and scope='601398.SH'
                """,Integer.class,f.config.source(),D,D));
            planner.plan(D.plusDays(1).atTime(10,0));
            assertEquals(0,db.queryForObject("select count(*) from md.feed_job where source=? and api like 'rt_min%' and from_day>?",
                    Integer.class,f.config.source(),D));
        }
    }
    @Test void coldBackfillAndRestartKeepDailyIncrementJobsSeparate() {
        try(var f=fixture(20)){
            String source=f.config.source(), symbol="601398.SH";
            publisher.publish(source,"stock_basic",List.of(Map.of("ts_code",symbol,"name","ICBC",
                    "exchange","SSE","list_status","L","list_date","20061027")));
            List<Map<String,String>> days=new ArrayList<>();
            for(int i=0;i<=7;i++)days.add(Map.of("exchange","SSE","cal_date",D.plusDays(i).format(FeedTask.BASIC),
                    "is_open",i==3||i==5||i==6?"0":"1"));
            publisher.publish(source,"trade_cal",days);

            var firstClose=D.plusDays(2);
            new FeedPlanner(f.queue,publisher).plan(firstClose.atTime(16,5));
            var restarted=new FeedPlanner(f.queue,publisher);
            restarted.plan(firstClose.atTime(17,0));
            restarted.plan(D.plusDays(7).atTime(16,6));
            var history=db.queryForList("""
                select api from md.feed_job where source=? and scope=? and round='history'
                and from_day=? and to_day=? order by api
                """,String.class,source,symbol,D,D.plusDays(1));
            assertEquals(List.of("adj_factor","daily","stk_limit","suspend_d"),history);
            for(String api:history){
                var dates=db.queryForList("""
                    select from_day from md.feed_job where source=? and scope=? and api=? and round='eod'
                    and from_day=to_day order by from_day
                    """,LocalDate.class,source,symbol,api);
                assertEquals(List.of(firstClose,D.plusDays(4),D.plusDays(7)),dates,api);
            }
            assertEquals(List.of(firstClose,D.plusDays(7)),db.queryForList("""
                select from_day from md.feed_job where source=? and scope=? and api='stk_limit'
                and round='opening' and from_day=to_day order by from_day
                """,LocalDate.class,source,symbol));
            assertEquals(12,db.queryForObject("""
                select count(*) from md.feed_job where source=? and api in ('daily','adj_factor','suspend_d')
                """,Integer.class,source));
        }
    }
    @Test void closeDoesNotWaitForMissingHistoricalCalendarOrRefetchWhenItArrives() {
        LocalDate start=LocalDate.of(2031,3,3), close=start.plusDays(1), following=close.plusDays(1);
        try(var f=fixture(20,upstream.port(),start)){
            String source=f.config.source(), symbol="601398.SH";
            publisher.publish(source,"stock_basic",List.of(Map.of("ts_code",symbol,"name","ICBC",
                    "exchange","SSE","list_status","L","list_date","20061027")));
            publisher.publish(source,"trade_cal",List.of(
                    Map.of("exchange","SSE","cal_date",start.toString(),"is_open","0","is_retracted","true"),
                    Map.of("exchange","SSE","cal_date",close.toString(),"is_open","1")));
            new FeedPlanner(f.queue,publisher).plan(close.atTime(16,5));
            new FeedPlanner(f.queue,publisher).plan(close.atTime(17,30));
            assertEquals(List.of("adj_factor","daily","stk_limit","suspend_d"),db.queryForList("""
                select api from md.feed_job where source=? and scope=? and round='eod'
                and from_day=? and to_day=? order by api
                """,String.class,source,symbol,close,close));
            assertEquals(0,db.queryForObject("""
                select count(*) from md.feed_history where source=? and symbol=? and start_policy=?
                """,Integer.class,source,symbol,start.toString()));
            publisher.publish(source,"trade_cal",List.of(
                    Map.of("exchange","SSE","cal_date",start.toString(),"is_open","1"),
                    Map.of("exchange","SSE","cal_date",following.toString(),"is_open","1")));
            new FeedPlanner(f.queue,publisher).plan(following.atTime(16,5));
            assertEquals(List.of("adj_factor","daily","stk_limit","suspend_d"),db.queryForList("""
                select api from md.feed_job where source=? and scope=? and round='history'
                and from_day=? and to_day=? order by api
                """,String.class,source,symbol,start,start));
            assertEquals(List.of(close,following),db.queryForList("""
                select from_day from md.feed_job where source=? and scope=? and api='stk_limit'
                and round='opening' and from_day=to_day order by from_day
                """,LocalDate.class,source,symbol));
            assertEquals(9,db.queryForObject("""
                select count(*) from md.feed_job where source=? and api in ('daily','adj_factor','suspend_d')
                """,Integer.class,source));
            assertEquals(following,db.queryForObject("""
                select scheduled_through from md.feed_history where source=? and symbol=? and start_policy=?
                """,LocalDate.class,source,symbol,start.toString()));
        }
    }
    @Test void dailyAttemptsExportToOtlpAndLinkToTheirDatabaseTrace() throws Exception {
        var receiver=com.sun.net.httpserver.HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        Map<String,List<String>> payloads=new ConcurrentHashMap<>();
        receiver.createContext("/",exchange->{
            try{
                if(!"POST".equals(exchange.getRequestMethod()) ||
                        !"application/x-protobuf".equals(exchange.getRequestHeaders().getFirst("Content-Type"))){
                    exchange.sendResponseHeaders(415,-1);
                    return;
                }
                // ISO-8859-1 preserves wire bytes, including the 16-byte protobuf trace ID.
                var bytes=exchange.getRequestBody().readAllBytes();
                payloads.computeIfAbsent(exchange.getRequestURI().getPath(),p->new CopyOnWriteArrayList<>())
                        .add(new String(bytes,StandardCharsets.ISO_8859_1));
                exchange.getResponseHeaders().set("Content-Type","application/x-protobuf");
                exchange.sendResponseHeaders(200,-1);
            }finally{exchange.close();}
        });
        receiver.start();
        String endpoint="http://127.0.0.1:"+receiver.getAddress().getPort();
        var options=Map.ofEntries(
                Map.entry("otel.sdk.disabled","false"), Map.entry("otel.traces.sampler","always_on"),
                Map.entry("otel.traces.exporter","otlp"), Map.entry("otel.metrics.exporter","otlp"),
                Map.entry("otel.logs.exporter","none"),
                Map.entry("otel.exporter.otlp.traces.protocol","http/protobuf"),
                Map.entry("otel.exporter.otlp.traces.endpoint",endpoint+"/v1/traces"),
                Map.entry("otel.exporter.otlp.metrics.protocol","http/protobuf"),
                Map.entry("otel.exporter.otlp.metrics.endpoint",endpoint+"/v1/metrics"));
        try(var sdk=AutoConfiguredOpenTelemetrySdk.builder().disableShutdownHook()
                .addPropertiesCustomizer(ignored->options).build().getOpenTelemetrySdk();
            var jvm=new JvmProcessMetrics(sdk);
            var f=fixture(20);
            var tracedClient=new TuShareFeed(f.config,mapper,sdk)){
            var secrets=new MockEnvironment().withProperty("MOCK_A","test-credential-primary")
                    .withProperty("MOCK_B","test-credential-secondary");
            var scheduler=new FeedScheduler(f.config,publisher,db,manager,mapper,secrets,sdk);
            var empty=new FeedTask(f.config.source(),"suspend_d","600010.SH",D,D,"","eod",12);
            var rateLimited=new FeedTask(f.config.source(),"daily","600009.SH",D,D,"","eod",12);
            f.queue.add(empty);
            scheduler.processOne(false,D.atTime(16,5),tracedClient);
            f.queue.add(rateLimited);
            scheduler.processOne(false,D.atTime(16,6),tracedClient);
            assertEquals(0,db.queryForObject("""
                select row_count from md.source_batch b join md.feed_attempt a on a.attempt_id=b.feed_attempt_id
                where a.job_key=? and a.outcome='ok'
                """,Integer.class,empty.key()));
            assertEquals("ready",db.queryForObject("select state from md.feed_job where job_key=? and reason='RATE'",
                    String.class,rateLimited.key()));
            var traces=db.queryForList("select trace_id from md.feed_attempt where job_key in (?,?)",
                    String.class,empty.key(),rateLimited.key());
            assertEquals(2,traces.size());
            assertEquals(2,new HashSet<>(traces).size());
            assertTrue(sdk.getSdkTracerProvider().forceFlush().join(10,TimeUnit.SECONDS).isSuccess());
            assertTrue(sdk.getSdkMeterProvider().forceFlush().join(10,TimeUnit.SECONDS).isSuccess());
            var spans=String.join("",payloads.get("/v1/traces"));
            for(var id:traces){
                assertTrue(id!=null && id.matches("[0-9a-f]{32}"));
                var wireId=new String(HexFormat.of().parseHex(id),StandardCharsets.ISO_8859_1);
                int position=spans.indexOf(wireId);
                assertTrue(position>=0 && spans.indexOf(wireId,position+wireId.length())>=0,
                        "The collect span and its outbound client span must share the persisted trace");
            }
            assertTrue(spans.contains("market.feed.collect"));
            assertTrue(spans.contains("provider.request"));
            assertTrue(spans.contains("publication.committed"));
            assertTrue(spans.contains("tushare.request"));
            assertTrue(spans.contains("http.response.status_code"));
            var metrics=String.join("",payloads.get("/v1/metrics"));
            assertTrue(metrics.contains("market.feed.attempts"));
            assertTrue(metrics.contains("market.feed.duration"));
            assertTrue(metrics.contains("market.tushare.request.duration"));
            assertTrue(metrics.contains("market.request.outcome"));
            assertTrue(metrics.contains("rate"));
            assertTrue(metrics.contains("jvm.memory.used"));
            assertTrue(metrics.contains("jvm.thread.count"));
            assertTrue(metrics.contains("market.jvm.gc.collections"));
            for(String token:List.of("test-credential-primary","test-credential-secondary")){
                assertFalse(spans.contains(token));
                assertFalse(metrics.contains(token));
            }
        }finally{receiver.stop(0);}
    }
    @Test void bootStartsOfflineAndSchedulesAnAuthorizedFeedOnAClosedDay() throws Exception {
        String source="boot-"+UUID.randomUUID().toString().substring(0,8);
        LocalDate today=LocalDate.now(FeedTask.SHANGHAI);
        for(boolean enabled:List.of(false,true)){
            String[] properties={"spring.main.keep-alive=false","market.http.enabled=false","market.feed.enabled="+enabled,
                    "market.cursor-secret=reserved-for-isolated-feed-tests-0123456789",
                    "spring.datasource.url="+System.getenv("MARKET_FEED_TEST_URL"),"spring.datasource.username="+System.getenv("MARKET_FEED_TEST_USER"),
                    "spring.datasource.password="+System.getenv("MARKET_FEED_TEST_PASSWORD"),"market.feed.source="+source,
                    "market.feed.endpoint=http://127.0.0.1:"+upstream.port(),"market.feed.allow-local-mock=true",
                    "market.feed.accounts.boot.token-ref=MOCK_BOOT","MOCK_BOOT=mock-boot",
                    "market.feed.accounts.boot.apis[0]=trade_cal","market.feed.parallelism=2",
                    "market.feed.history-start="+today,"market.feed.minute-label=end","market.feed.symbols[0]=601398.SH"};
            try(var context=new org.springframework.boot.builder.SpringApplicationBuilder(cn.tradingagents.marketdata.MarketApplication.class)
                    .web(org.springframework.boot.WebApplicationType.NONE).initializers(ctx->
                        org.springframework.boot.test.util.TestPropertyValues.of(properties).applyTo(ctx)).run()){
                assertEquals(enabled,context.getBean(FeedScheduler.class).isRunning());
                if(enabled){
                    long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(15);
                    int total=0;
                    do{
                        Thread.sleep(150);
                        total=db.queryForObject("select count(*) from md.source_batch where source=? and endpoint='trade_cal'",Integer.class,source);
                    }while(total==0&&System.nanoTime()<deadline);
                    assertTrue(total>0,"active worker published the calendar via HTTP");
                    assertEquals(0,db.queryForObject("select count(*) from md.feed_job where source=? and api like 'rt_min%'",Integer.class,source));
                }
            }
        }
    }
}

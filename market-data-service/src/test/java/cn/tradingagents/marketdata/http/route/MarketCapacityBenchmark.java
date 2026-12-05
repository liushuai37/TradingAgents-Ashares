package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpProperties;
import cn.tradingagents.marketdata.http.MarketHttpServer;
import cn.tradingagents.marketdata.migration.V1__Sharded_market_facts;
import cn.tradingagents.marketdata.query.MarketQueries;
import cn.tradingagents.marketdata.store.MarketPublisher;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.databind.json.JsonMapper;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.util.*;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.mock.env.MockEnvironment;

import static org.junit.jupiter.api.Assertions.*;

/** Opt-in only via scripts/benchmark_market_capacity.py, which creates its own PostgreSQL cluster. */
@EnabledIfEnvironmentVariable(named="CAPACITY_REPORT", matches=".+")
class MarketCapacityBenchmark {
    static final String SOURCE = "synthetic-capacity-benchmark";
    static final ObjectMapper JSON = JsonMapper.builder().findAndAddModules()
            .disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS).build();
    final String service = "http://127.0.0.1:" + System.getenv("CAPACITY_HTTP_PORT");
    @TempDir Path temporary;
    JdbcTemplate db;
    MarketPublisher publisher;

    @Test void measure() throws Exception {
        var config = new HikariConfig();
        int port = Integer.parseInt(System.getenv("CAPACITY_PG_PORT"));
        config.setJdbcUrl("jdbc:postgresql://127.0.0.1:"+port+"/capacity_benchmark");
        config.setUsername("capacity");
        config.setMaximumPoolSize(4);
        try (var source = new HikariDataSource(config)) {
            db = new JdbcTemplate(source);
            assertFalse(db.queryForObject("SELECT to_regnamespace('md') IS NOT NULL", Boolean.class));
            Flyway.configure().dataSource(source).locations("classpath:db").javaMigrations(new V1__Sharded_market_facts()).load().migrate();
            assertEquals(128, db.queryForObject("SELECT count(*) FROM pg_inherits WHERE inhparent='md.minute_rev'::regclass", Integer.class));
            publisher = new MarketPublisher(db, JSON, new DataSourceTransactionManager(source));
            var query = new MarketQueries(db, JSON, "isolated-synthetic-capacity-benchmark-key");
            var env = new MockEnvironment().withProperty(MarketHttpProperties.HOST,"127.0.0.1")
                    .withProperty(MarketHttpProperties.PORT,System.getenv("CAPACITY_HTTP_PORT"))
                    .withProperty(MarketHttpProperties.WORKERS,"4").withProperty(MarketHttpProperties.QUEUE_SIZE,"32")
                    .withProperty(MarketHttpProperties.MAX_RESPONSE_BYTES,"8388608");
            var server = new MarketHttpServer(List.of(new IntradayMinutesRoute(query)), JSON, env);
            server.start();
            try {
                List<Object> results = new ArrayList<>();
                for (String size: System.getenv("CAPACITY_SIZES").split(",")) {
                    int index=results.size();
                    results.add(scenario(Integer.parseInt(size), index));
                }
                var output = Map.of("postgres",db.queryForObject("SHOW server_version",String.class),
                        "java",System.getProperty("java.runtime.version"),"finishedAt",Instant.now().toString(),
                        "physicalPartitions",128,"pageSize",1000,"writerBatch",500,"results",results);
                JSON.writerWithDefaultPrettyPrinter().writeValue(Path.of(System.getenv("CAPACITY_REPORT")).toFile(),output);
            } finally { server.stop(); }
        }
    }

    Map<String,Object> scenario(int count, int index) throws Exception {
        String day=LocalDate.of(2025,1,6).plusWeeks(index).toString();
        List<String> symbols=new ArrayList<>();
        List<Map<String,String>> names=new ArrayList<>();
        for (int i=0; i<count; i++) {
            String symbol=String.format(Locale.ROOT,"T%06d.SH",index*10000+i);
            symbols.add(symbol);
            names.add(Map.of("ts_code",symbol,"name","模拟证券"+symbol,"list_date","20240102","exchange","SSE","list_status","L"));
        }
        write("stock_basic",names);
        long before=bytes();
        List<Double> durations=new ArrayList<>();
        List<Map<String,String>> bars=new ArrayList<>();
        for (String symbol:symbols) bars.add(bar(symbol,day,31,"10"));
        long start=System.nanoTime();
        write("stk_mins",bars);
        durations.add(seconds(start));
        var first=new Reader(day).read(null,false,null);
        assertEquals(count,first.rows.size());
        assertEquals(new HashSet<>(symbols),first.symbols());
        String probe=symbols.get(0);
        boolean checkCorrections=index==0;
        if (checkCorrections) pythonConsumer(day,probe);
        Path cursor=temporary.resolve("cursor-"+index);
        Files.writeString(cursor,first.resume); // Simulate a stopped client after acknowledging the first round.
        for(int minute:List.of(32,33)) {
            bars.clear();
            for (String symbol:symbols) bars.add(bar(symbol,day,minute,"10"));
            start=System.nanoTime();
            write("stk_mins",bars);
            durations.add(seconds(start));
        }
        if (checkCorrections) {
            publisher.publish(SOURCE,"stk_mins",List.of(bar(probe,day,31,"12")));
            publisher.publish(SOURCE,"stk_mins",List.of(Map.of("ts_code",probe,"trade_time",day+" 09:32:00","is_retracted","true")));
        }
        int pending=count*2+(checkCorrections?2:0);
        start=System.nanoTime();
        var changes=new Reader(day).read(Files.readString(cursor),true,null);
        double catchup=seconds(start);
        assertEquals(pending,changes.rows.size());
        assertEquals(new HashSet<>(symbols),changes.symbols());
        var result=new LinkedHashMap<String,Object>();
        result.put("symbols",count);
        result.put("tradeDate",day);
        result.put("publishSeconds",durations);
        result.put("quotes",count*3);
        result.put("pausedChangeBacklog",pending);
        result.put("catchupSeconds",catchup);
        result.put("catchupHttpPages",changes.pages);
        result.put("resumeWatermark",changes.version);
        result.put("completeSymbols",changes.symbols().size());
        assertEquals(head(),Long.parseLong(changes.version.split(":")[1]));
        assertEquals(0,new Reader(day).read(changes.resume,true,null).rows.size());
        var live=new Reader(day).read(null,false,null);
        int expected=count*3-(checkCorrections?1:0);
        var keys=new HashSet<String>();
        for(var row:live.rows) keys.add(row.path("symbol").asText()+"/"+row.path("minuteEndAt").asText());
        assertEquals(expected,live.rows.size());
        assertEquals(expected,keys.size());
        result.put("liveBars",live.rows.size());
        result.put("remainingChangeBacklog",0);
        result.put("failedMissingOrDuplicate",expected-keys.size());
        result.put("activeShards",db.queryForObject("SELECT count(DISTINCT shard_id) FROM md.minute_rev WHERE trade_date=?::date",Integer.class,day));
        result.put("databaseGrowthBytes",bytes()-before);
        if(checkCorrections) {
            assertEquals(1,changes.rows.stream().filter(r->r.path("operation").asText().equals("correct")).count());
            assertEquals(1,changes.rows.stream().filter(r->r.path("operation").asText().equals("retract")).count());
            var old=new Reader(day).read(null,false,first.version);
            assertEquals(first.rows,old.rows);
            var remaining=live.rows.stream().filter(r->r.path("symbol").asText().equals(probe)).toList();
            assertEquals(2,remaining.size());
            assertEquals(12.0,remaining.get(0).at("/bar/close").asDouble());
            long original=head();
            publisher.publish(SOURCE,"stk_mins",List.of(bar(probe,day,31,"12")));
            assertEquals(original,head());
            start=System.nanoTime();
            var restored=pythonConsumer(day,probe);
            result.put("pythonRestartSeconds",seconds(start));
            assertEquals(changes.version,restored.path("dataVersion").asText());
            assertEquals(restored,pythonConsumer(day,probe));
            result.put("checkedCorrectionRetractionReplayAndFrozenVersion",true);
        }
        System.out.println("CAPACITY "+JSON.writeValueAsString(result));
        return result;
    }

    void write(String endpoint,List<Map<String,String>> rows) {
        for (int i=0;i<rows.size();i+=500) publisher.publish(SOURCE,endpoint,rows.subList(i,Math.min(i+500,rows.size())));
    }
    static Map<String,String> bar(String symbol,String day,int minute,String price) {
        return Map.of("ts_code",symbol,"trade_time",day+" 09:"+minute+":00","open",price,"high",price,
                "low",price,"close",price,"vol","1000","amount","100");
    }
    long bytes() { return db.queryForObject("SELECT pg_database_size(current_database())",Long.class); }
    long head() { return db.queryForObject("SELECT release_id FROM md.publish_head WHERE singleton",Long.class); }
    static double seconds(long since) { return (System.nanoTime()-since)/1e9; }

    JsonNode pythonConsumer(String day,String symbol) throws Exception {
        var journal=Path.of(System.getenv("CAPACITY_REPORT")).resolveSibling("consumer.db");
        var process=new ProcessBuilder(System.getenv("CAPACITY_PYTHON"),"-m","market_research.minute_feed",
                "--url",service,"--db",journal.toString(),"--symbol",symbol,"--day",day)
                .directory(Path.of(System.getenv("CAPACITY_ROOT")).toFile()).redirectErrorStream(true).start();
        String output=new String(process.getInputStream().readAllBytes(),StandardCharsets.UTF_8);
        assertEquals(0,process.waitFor(),output);
        return JSON.readTree(output);
    }

    record Round(String version,String resume,List<JsonNode> rows,int pages) {
        Set<String> symbols() {
            Set<String> result=new HashSet<>();
            for (JsonNode row:rows) result.add(row.path("symbol").asText());
            return result;
        }
    }
    class Reader {
        final String day;
        final HttpClient client=HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
        Reader(String day) { this.day=day; }
        Round read(String cursor,boolean changes,String pinned) throws Exception {
            List<JsonNode> rows=new ArrayList<>();
            String version=null;
            int pages=0;
            while(true) {
                String url=service+"/v1/market/intraday-minutes?tradeDate="+day+"&pageSize=1000&mode="+(changes?"changes":"snapshot");
                if(cursor!=null) url+="&cursor="+URLEncoder.encode(cursor,StandardCharsets.UTF_8);
                if(pinned!=null) url+="&dataVersion="+URLEncoder.encode(pinned,StandardCharsets.UTF_8);
                var response=client.send(HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(60)).build(),
                        HttpResponse.BodyHandlers.ofString());
                assertEquals(200,response.statusCode(),()->response.body().substring(0,Math.min(400,response.body().length())));
                var page=JSON.readTree(response.body());
                if(version==null) version=page.get("dataVersion").asText();
                assertEquals(version,page.get("dataVersion").asText());
                long watermark=Long.parseLong(version.split(":")[1]);
                for(var row:page.get("rows")) {
                    assertEquals(day,row.path("tradeDate").asText());
                    assertTrue(row.get("releaseId").asLong()<=watermark);
                    var available=Instant.parse(row.get("availableAt").asText());
                    assertFalse(available.isBefore(Instant.parse(row.get("minuteEndAt").asText())));
                    assertFalse(available.isAfter(Instant.parse(page.get("availableAt").asText())));
                    rows.add(row);
                }
                pages++;
                if(page.path("nextCursor").isNull()) return new Round(version,page.get("resumeCursor").asText(),rows,pages);
                cursor=page.get("nextCursor").asText();
            }
        }
    }
}

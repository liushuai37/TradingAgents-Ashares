package cn.tradingagents.marketdata.feed;

import com.fasterxml.jackson.core.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.netty.channel.ChannelOption;
import io.netty.handler.codec.http.HttpHeaderNames;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.DoubleHistogram;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.Tracer;
import java.io.*;
import java.time.Duration;
import java.util.*;
import reactor.core.publisher.Mono;
import reactor.netty.http.client.HttpClient;
import reactor.netty.resources.ConnectionProvider;

final class TuShareFeed implements AutoCloseable {
    enum Failure {RATE, TOKEN, PERMISSION, TRANSIENT, TRUNCATED, INVALID}
    static final class Fault extends RuntimeException {
        final Failure type;
        final long retrySeconds;
        final String detail;
        Fault(Failure type){this(type,60);}
        Fault(Failure type,long seconds){this(type,seconds,"response_"+type.name().toLowerCase(Locale.ROOT));}
        Fault(Failure type,long seconds,String detail){super(type.name());this.type=type;this.retrySeconds=seconds;this.detail=detail;}
    }
    private final FeedProperties config;
    private final ObjectMapper mapper;
    private final ConnectionProvider pool;
    private final HttpClient client;
    private final Tracer tracer;
    private final DoubleHistogram requestDuration;
    private static final AttributeKey<String> API = AttributeKey.stringKey("market.api");
    private static final AttributeKey<String> OUTCOME = AttributeKey.stringKey("market.request.outcome");

    TuShareFeed(FeedProperties config,ObjectMapper mapper) {
        this(config,mapper,OpenTelemetry.noop());
    }
    TuShareFeed(FeedProperties config,ObjectMapper mapper,OpenTelemetry telemetry) {
        this.config=config;this.mapper=mapper;
        tracer=telemetry.getTracer("cn.tradingagents.marketdata.tushare");
        requestDuration=telemetry.getMeter("cn.tradingagents.marketdata.tushare")
                .histogramBuilder("market.tushare.request.duration")
                .setDescription("TuShare request duration through response validation").setUnit("s").build();
        pool=ConnectionProvider.builder("market-feed").maxConnections(config.parallelism())
                .pendingAcquireTimeout(Duration.ofSeconds(3)).build();
        client=HttpClient.create(pool).followRedirect(false).disableRetry(true)
                .option(ChannelOption.CONNECT_TIMEOUT_MILLIS,5000).responseTimeout(Duration.ofSeconds(10));
    }
    List<Map<String,String>> call(FeedTask task, String token) {
        String api=FeedTask.FIELDS.containsKey(task.api())?task.api():"unknown";
        var span=tracer.spanBuilder("tushare.request").setSpanKind(SpanKind.CLIENT)
                .setAttribute(API,api).setAttribute("http.request.method","POST").startSpan();
        long started=System.nanoTime();
        String outcome="transient";
        try {
            var rows=request(task,token,span);
            outcome="ok";
            return rows;
        } catch(Fault failure) {
            outcome=failure.type.name().toLowerCase(Locale.ROOT);
            throw failure;
        } finally {
            if(!outcome.equals("ok"))span.setAttribute("error.type",outcome).setStatus(StatusCode.ERROR);
            span.setAttribute(OUTCOME,outcome);
            requestDuration.record((System.nanoTime()-started)/1_000_000_000.0, Attributes.of(API,api,OUTCOME,outcome));
            span.end();
        }
    }
    private List<Map<String,String>> request(FeedTask task,String token,Span span) {
        byte[] bytes;
        try {
            String request=mapper.writeValueAsString(Map.of("api_name",task.api(),"params",task.params(config.labelFor(task.api())),
                    "fields",FeedTask.FIELDS.get(task.api()),"token",token));
            var transport=task.marketClose() ? client.responseTimeout(Duration.ofSeconds(75)) : client;
            bytes=transport.headers(h->h.set(HttpHeaderNames.CONTENT_TYPE,"application/json"))
                    .post().uri(config.endpoint().toString()).send((req,out)->out.sendString(Mono.just(request)))
                    .response((res,body)->{
                        int status=res.status().code();
                        span.setAttribute("http.response.status_code",(long)status);
                        if (status!=200) {
                            long delay=60;
                            try {delay=Math.max(1,Math.min(86400,Long.parseLong(res.responseHeaders().get("Retry-After"))));}
                            catch(NumberFormatException ignored){}
                            return Mono.<byte[]>error(new Fault(status==429?Failure.RATE:status==401?Failure.TOKEN:
                                    status==403?Failure.PERMISSION:status>=500?Failure.TRANSIENT:Failure.INVALID,delay,"http_"+status));
                        }
                        return body.asByteArray().reduceWith(ByteArrayOutputStream::new,(out,chunk)->{
                            if(chunk.length>config.maxResponseBytes()-out.size())throw new Fault(Failure.TRUNCATED,0,"response_byte_limit");
                            out.writeBytes(chunk);return out;
                        }).map(ByteArrayOutputStream::toByteArray);
                    }).single().timeout(Duration.ofSeconds(task.marketClose() ? 90 : 18)).block();
        } catch(Fault f){throw f;}
          catch(Exception ex){
              Throwable cause=ex;
              while(cause.getCause()!=null && cause.getCause()!=cause) cause=cause.getCause();
              throw new Fault(Failure.TRANSIENT,10,"transport_"+cause.getClass().getSimpleName());
          }
        try {return decode(mapper,bytes,task);}
        catch(Fault f){throw f;}
        catch(Exception e){throw new Fault(Failure.INVALID);}
    }

    // Preserve numeric token text so the source projection can reproduce a frozen data version.
    static List<Map<String,String>> decode(ObjectMapper mapper,byte[] bytes,FeedTask task) throws IOException {
        Integer code=null;String message="";boolean more=false;
        List<String> fields=new ArrayList<>();
        List<List<String>> items=new ArrayList<>();boolean sawItems=false;
        try(JsonParser p=mapper.getFactory().createParser(bytes)){
            expect(p.nextToken(),JsonToken.START_OBJECT);
            while(p.nextToken()==JsonToken.FIELD_NAME){
                String name=p.currentName();JsonToken value=p.nextToken();
                switch(name){
                    case "code" -> code=p.getIntValue();
                    case "msg" -> message=Objects.toString(p.getValueAsString(),"");
                    case "has_more" -> more|=p.getValueAsBoolean(false);
                    case "data" -> {
                        if(value==JsonToken.VALUE_NULL)break;
                        expect(value,JsonToken.START_OBJECT);
                        while(p.nextToken()==JsonToken.FIELD_NAME){
                            String key=p.currentName(); value=p.nextToken();
                            if(key.equals("fields")){
                                expect(value,JsonToken.START_ARRAY);
                                while(p.nextToken()!=JsonToken.END_ARRAY){expect(p.currentToken(),JsonToken.VALUE_STRING);fields.add(p.getText());}
                            }else if(key.equals("items")){
                                expect(value,JsonToken.START_ARRAY);sawItems=true;
                                while(p.nextToken()!=JsonToken.END_ARRAY){
                                    expect(p.currentToken(),JsonToken.START_ARRAY);var item=new ArrayList<String>();
                                    while(p.nextToken()!=JsonToken.END_ARRAY){
                                        if(p.currentToken()==null||!p.currentToken().isScalarValue())throw new Fault(Failure.INVALID);
                                        item.add(p.currentToken()==JsonToken.VALUE_NULL?null:p.getText());
                                    }
                                    items.add(item);
                                }
                            }else if(key.equals("has_more"))more|=p.getValueAsBoolean(false);
                            else p.skipChildren();
                        }
                    }
                    default -> p.skipChildren();
                }
            }
            expect(p.currentToken(),JsonToken.END_OBJECT);
            if(p.nextToken()!=null)throw new Fault(Failure.INVALID);
        }
        if(code==null)throw new Fault(Failure.INVALID);
        if(code!=0){
            String lower=message.toLowerCase(Locale.ROOT);
            if(code==429 || lower.matches("(?s).*(频率|频次|每分钟|频繁|rate limit|quota).*"))throw new Fault(Failure.RATE);
            if(code==401||lower.matches("(?s).*(token.{0,15}(无效|错误|失效|invalid)|invalid.{0,10}token).*"))throw new Fault(Failure.TOKEN);
            if(code==403||code==2002||lower.matches("(?s).*(无权|权限|积分|permission).*"))throw new Fault(Failure.PERMISSION);
            throw new Fault(code>=500&&code<600?Failure.TRANSIENT:Failure.INVALID,60,"provider_code_"+code);
        }
        if(more||items.size()>=task.rowCap())throw new Fault(Failure.TRUNCATED,0,more?"provider_has_more":"provider_row_limit");
        if(!sawItems || fields.isEmpty() || new HashSet<>(fields).size()!=fields.size())throw new Fault(Failure.INVALID);
        Set<String> keys=switch(task.api()){
            case CompanyAnnouncements.API->Set.of("ann_date","ts_code","name","title","url");
            case "top_list","top_inst"->Set.of(FeedTask.FIELDS.get(task.api()).split(","));
            case "fina_audit"->Set.of("ts_code","ann_date","end_date","audit_result");
            case "trade_cal"->Set.of("exchange","cal_date","is_open");
            case "stock_basic"->Set.of("ts_code","exchange","list_status");
            case "index_classify"->Set.of("index_code","level","industry_name");
            case "index_basic"->Set.of("ts_code","name");
            case "index_member_all"->Set.of("ts_code","l1_code","in_date","out_date","is_new");
            case "suspend_d"->Set.of("ts_code","trade_date","suspend_type","suspend_timing");
            case "adj_factor"->Set.of("ts_code","trade_date","adj_factor");
            case "rt_min","rt_min_daily","rt_idx_min","rt_idx_min_daily"->Set.of("ts_code","time","open","high","low","close");
            case "stk_mins","idx_mins"->Set.of("ts_code","trade_time","open","high","low","close","vol","amount");
            case "stk_limit"->Set.of("ts_code","trade_date","pre_close","up_limit","down_limit");
            default->Set.of("ts_code","trade_date","open","high","low","close");
        };
        if(!fields.containsAll(keys))throw new Fault(Failure.INVALID);
        Set<String> requested=Set.of(FeedTask.FIELDS.get(task.api()).split(","));
        var result=new ArrayList<Map<String,String>>();
        for(var item:items){
            if(item.size()!=fields.size())throw new Fault(Failure.INVALID);
            var row=new LinkedHashMap<String,String>();
            for(int i=0;i<fields.size();i++)if(requested.contains(fields.get(i)))row.put(fields.get(i),item.get(i));
            result.add(row);
        }
        return result;
    }
    private static void expect(JsonToken t,JsonToken required){if(t!=required)throw new Fault(Failure.INVALID);}
    public void close(){pool.disposeLater().block(Duration.ofSeconds(5));}
}

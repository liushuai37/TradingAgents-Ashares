package cn.tradingagents.marketdata.feed;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class FeedTaskTest {
    static final LocalDate D=LocalDate.of(2026,11,30);
    static final ObjectMapper M=new ObjectMapper();
    @Test void truncatedResponsesNeverBecomeAuthoritativeEmptyData() throws Exception {
        FeedTask t=new FeedTask("fixture","suspend_d","601398.SH",D,D.plusDays(2),"","",1);
        var chunks=t.split();
        assertEquals(D.plusDays(1),chunks.get(0).to());
        assertEquals(D.plusDays(2),chunks.get(1).from());
        var unknown=Map.of("code",0,"data",Map.of("fields",List.of("ts_code"),"items",List.of()));
        var more=Map.of("code",0,"data",Map.of("fields",List.of("ts_code"),"items",List.of(),"has_more",true));
        assertEquals(TuShareFeed.Failure.INVALID,assertThrows(TuShareFeed.Fault.class,()->TuShareFeed.decode(M,M.writeValueAsBytes(unknown),t)).type);
        assertEquals(TuShareFeed.Failure.TRUNCATED,assertThrows(TuShareFeed.Fault.class,()->TuShareFeed.decode(M,M.writeValueAsBytes(more),t)).type);
        var adj=new FeedTask("fixture","adj_factor","601398.SH",D,D,"","",1);
        var raw="{\"code\":0,\"data\":{\"fields\":[\"ts_code\",\"trade_date\",\"adj_factor\"],\"items\":[[\"601398.SH\",\"20261130\",2.0000]]}}";
        assertEquals("2.0000",TuShareFeed.decode(M,raw.getBytes(StandardCharsets.UTF_8),adj).get(0).get("adj_factor"));
    }
    @Test void bothSourceLabelsExcludeLunchFutureAndOtherDays() {
        var t=new FeedTask("fixture","rt_min_daily","601398.SH",D,D,"09:31/15:00","",1);
        var input=List.of("09:30:00","11:30:00","12:55:00","13:00:00","13:01:00","15:00:00").stream()
                .map(time->Map.of("ts_code","601398.SH","time",D+" "+time)).toList();
        assertEquals(2,t.normalize(input,"start",D.atTime(13,1)).size());
        assertEquals(2,t.normalize(input,"end",D.atTime(13,1)).size());
        assertThrows(IllegalArgumentException.class,()->t.normalize(input,"unverified",D.atTime(15,1)));
        var wrong=Map.of("ts_code","600000.SH","time",D+" 09:31:00");
        assertThrows(IllegalArgumentException.class,()->t.normalize(List.of(wrong),"end",D.atTime(10,1)));
    }
    @Test void sourceBusinessErrorsAreRedacted(){
        var t=new FeedTask("fixture","daily","601398.SH",D,D,"","",1);
        var payload=Map.of("code",-2001,"msg","Token无效 secret-is-not-logged");
        var fault=assertThrows(TuShareFeed.Fault.class,()->TuShareFeed.decode(M,M.writeValueAsBytes(payload),t));
        assertEquals(TuShareFeed.Failure.TOKEN,fault.type);
        assertFalse(fault.getMessage().contains("secret"));
    }
    @Test void shanghaiTSymbolHasTheSameRoutingAndScopeRules(){
        assertTrue(FeedTask.STOCK.matcher("T123456.SH").matches());
        assertFalse(FeedTask.STOCK.matcher("T123456.SZ").matches());
        assertEquals("SSE",FeedTask.exchange("T123456.SH"));
        var t=new FeedTask("fixture","stock_basic","SSE:L",D,D,"","",1);
        assertEquals(1,t.normalize(List.of(Map.of("ts_code","T123456.SH","exchange","SSE","list_status","L")),"end",D.atTime(16,0)).size());
    }
}

package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.query.QueryException;
import cn.tradingagents.marketdata.query.bo.CompanyAnnouncementQuery;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.LocalDate;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class CompanyAnnouncementsTest {
    static final LocalDate DAY = LocalDate.of(2026,11,30);
    static final FeedTask TASK = new FeedTask("tushare", CompanyAnnouncements.API, "601398.SH",
            DAY.withDayOfMonth(1),DAY,"","anns-20261130T10",40);
    static final Map<String,String> NOTICE = Map.of("ts_code",TASK.scope(),"ann_date","20261130",
            "title","测试公告","url","https://example.com/notice?id=1","name","工商银行");

    @Test void boundsAndPinsAreCheckedAtTheRoute() {
        var params = new HashMap<>(Map.of("symbol","601398.SH","from","2026-11-01","to","2026-12-01"));
        assertEquals(DAY.withDayOfMonth(1),CompanyAnnouncementQuery.from(params,true).from());
        params.put("requestId",TASK.round());
        assertEquals(TASK.round(),CompanyAnnouncementQuery.from(params,false).requestId());
        assertThrows(QueryException.class,() -> CompanyAnnouncementQuery.from(params,true));
        params.put("to","2026-12-02");
        assertThrows(QueryException.class,() -> CompanyAnnouncementQuery.from(params,false));
    }

    @Test void stableOrderAndExplicitMissingTime() {
        var first = new HashMap<>(NOTICE);
        first.put("url","http://example.com/document.pdf");
        first.put("rec_time","2026-11-30 20:15:02");
        var rows = CompanyAnnouncements.normalize(TASK,List.of(NOTICE,first,NOTICE));
        assertEquals(2,rows.size());
        assertEquals(first,rows.get(0));
        assertTrue(rows.get(1).containsKey("rec_time"));
        assertNull(rows.get(1).get("rec_time"));
        assertEquals(rows,CompanyAnnouncements.normalize(TASK,List.of(first,NOTICE)));
        first.put("url",NOTICE.get("url"));
        assertThrows(IllegalArgumentException.class,() -> CompanyAnnouncements.normalize(TASK,List.of(first,NOTICE)));
    }

    @Test void malformedAndOutOfScopeRowsCannotCertifyAWindow() {
        for (var field : Map.of("ann_date","20261030","ts_code","000001.SZ","title","","url","file:///foo").entrySet()) {
            var bad = new HashMap<>(NOTICE);
            bad.put(field.getKey(),field.getValue());
            assertThrows(IllegalArgumentException.class,() -> CompanyAnnouncements.normalize(TASK,List.of(bad)));
        }
    }

    @Test void exactProviderCapFailsEvenWithoutContinuationFlag() throws Exception {
        var mapper = new ObjectMapper();
        var fields = List.of(FeedTask.FIELDS.get(TASK.api()).split(","));
        var items = Collections.nCopies(2000,fields.stream().map(NOTICE::get).toList());
        byte[] response = mapper.writeValueAsBytes(Map.of("code",0,"data",Map.of("fields",fields,"items",items)));
        assertEquals(TuShareFeed.Failure.TRUNCATED,assertThrows(TuShareFeed.Fault.class,
                () -> TuShareFeed.decode(mapper,response,TASK)).type);
        assertTrue(TASK.split().isEmpty());
    }
}

package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.query.bo.MarketCloseQuery;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class MarketCloseTest {
    private final LocalDate day=LocalDate.of(2026,12,2);
    @Test void singleDateSubmissionIsBoundedToClosingDatasets() {
        var q=MarketCloseQuery.from(Map.of("dataset","daily","date",day.toString()),true);
        assertEquals(day,q.date());
        for(var extra:List.of(Map.of("dataset","trade_cal","date",day.toString()),
                Map.of("dataset","daily","date",day.toString(),"requestId","close-20261203T17"),
                Map.of("dataset","daily","date",day.toString(),"symbol","601398.SH")))
            assertThrows(RuntimeException.class,()->MarketCloseQuery.from(extra,true));
    }
    @Test void verifyTheEntirePacketBeforeFilteringDirectory() {
        var t=new FeedTask("sample","daily",MarketCloseRequests.SCOPE,day,day,"","close-20261204T12",14);
        var a=Map.of("ts_code","601398.SH","trade_date","20261202");
        assertEquals(Map.of("trade_date","20261202"),t.params("end"));
        assertThrows(IllegalArgumentException.class,()->MarketCloseRequests.validate(t,List.of(a,a)));
        // The excluded fund would otherwise hide a date mix-up in a supposedly complete response.
        assertThrows(IllegalArgumentException.class,()->MarketCloseRequests.validate(t,List.of(a,
                Map.of("ts_code","510050.SH","trade_date","20261201"))));
        assertThrows(IllegalArgumentException.class,()->MarketCloseRequests.validate(t,List.of(a,
                Map.of("ts_code","123456.XX","trade_date","20261202"))));
    }
}

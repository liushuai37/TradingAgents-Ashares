package cn.tradingagents.marketdata.store;

import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class MarketPublisherTest {
    @Test void historicalShanghaiVendorCodeStaysDistinctFromTheCurrentListing() {
        String historical=SourceRows.symbol(" t600018.sh ");
        assertEquals("T600018.SH",historical);
        assertEquals("SSE",SourceRows.exchange(historical));
        assertNotEquals(SourceRows.symbol("600018.SH"),historical);
        for (String invalid:List.of("T600018.SZ","T600018.BJ","TT600018.SH","T60018.SH","600018","T600018.ſH")) {
            assertThrows(IllegalArgumentException.class,()->SourceRows.symbol(invalid),invalid);
        }
        for(String status:List.of("D","P","L")) {
            var listing=SourceRows.parse("stock_basic",Map.of("ts_code",historical,"exchange","SSE","list_status",status),Instant.now());
            assertEquals(status,listing.canonical().get("list_status"));
        }
        assertThrows(IllegalArgumentException.class,()->SourceRows.parse("stock_basic",
            Map.of("ts_code",historical,"exchange","SZSE","list_status","D"),Instant.now()));
    }
    @Test void normalizesSemanticNumbersButPreservesOnlyWhitelistedSourceStrings() {
        var input=new HashMap<>(Map.of("ts_code","601398.SH","trade_date","20261202","open","9.10",
            "low","9.0","high","9.2","close","9.1","vol","2.00","token","redacted"));
        var value=SourceRows.parse("daily",input,Instant.now());
        assertEquals("9.1",value.canonical().get("open"));
        assertEquals("9.10",value.payload().get("open"));
        assertFalse(value.payload().containsKey("token"));
        var original = new LinkedHashMap<String,String>();
        original.put("open", "9.10");
        original.put("token", "redacted");
        original.put("ts_code", "601398.SH");
        assertEquals(List.of("open", "ts_code"),
            new ArrayList<>(SourceRows.projection(original, "ts_code open").keySet()));
        assertThrows(IllegalArgumentException.class,()->{
            input.put("close","12"); SourceRows.parse("daily",input,Instant.now());
        });
    }

    @Test void distinctSuspensionSlotsAndPartialDayValuesSurviveMapping() {
        var input=Map.of("ts_code","601398.SH","trade_date","20261202","suspend_type","S","suspend_timing","10:00-10:30");
        var row=SourceRows.parse("suspend_d",input,Instant.now());
        assertEquals("S:timing:10:00-10:30",row.row_key());
        assertEquals("10:00-10:30",row.payload().get("suspend_timing"));
    }

    @Test void rejectsUnclosedMinuteAndCannotLoseShanghaiTimeZone() {
        var row=new HashMap<>(Map.of("ts_code","601398.SH","trade_time","2026-12-02 09:31:00",
            "open","1","high","1","low","1","close","1","vol","0","amount","0"));
        var end=Instant.parse("2026-12-02T01:31:00Z");
        assertEquals(end.toString(),SourceRows.parse("minute",row,end).row_key());
        assertThrows(IllegalArgumentException.class,()->SourceRows.parse("minute",row,end.minusSeconds(1)));
        row.put("trade_date","20261201");
        assertThrows(IllegalArgumentException.class,()->SourceRows.parse("minute",row,end));
    }
}

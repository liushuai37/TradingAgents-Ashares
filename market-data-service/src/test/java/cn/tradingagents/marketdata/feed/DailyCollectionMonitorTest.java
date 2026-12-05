package cn.tradingagents.marketdata.feed;

import java.util.Map;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class DailyCollectionMonitorTest {
    @Test void emptyDailyAndFactorAreAccountedForOnlyWithAConfirmedFullDaySuspension() {
        var empty = new DailyCollectionMonitor.Receipt("done","ok",null,false,false,false);
        var suspension = new DailyCollectionMonitor.Receipt("done","ok",null,true,true,true);
        var rows = Map.of("600001.SH",Map.of("daily",empty,"adj_factor",empty,"suspend_d",suspension));
        for (String dataset : java.util.List.of("daily","adj_factor")) {
            var report = DailyCollectionMonitor.summarize(dataset, rows, Map.of("SSE","open"), true);
            assertEquals(1,report.complete());
            assertEquals(1,report.suspended());
            assertEquals(0,report.stored());
        }
        var partial = new DailyCollectionMonitor.Receipt("done","ok",null,true,true,false);
        var partialRows = Map.of("600001.SH",Map.of("daily",empty,"adj_factor",empty,"suspend_d",partial));
        assertEquals(1,DailyCollectionMonitor.summarize("daily",partialRows,Map.of("SSE","open"),true).missing());
    }
}

package cn.tradingagents.marketdata.query;

import cn.tradingagents.marketdata.query.bo.DailyBarsQuery;
import cn.tradingagents.marketdata.query.bo.IndexCatalogQuery;
import cn.tradingagents.marketdata.query.bo.IndexDailyQuery;
import cn.tradingagents.marketdata.query.bo.IndexKind;
import cn.tradingagents.marketdata.query.bo.IndustryMembershipQuery;
import cn.tradingagents.marketdata.query.bo.MinuteBarsQuery;
import cn.tradingagents.marketdata.query.bo.SourceTable;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

class QueryBindingTest {
    private static final String STOCK = "601398.SH";
    private static final String DAY = "2026-12-02";

    @Test
    void datesSelectionsAndDefaultsAreTyped() {
        var daily = DailyBarsQuery.from(Map.of("symbols", STOCK, "from", DAY, "to", DAY));
        assertEquals("bars", daily.projection());
        assertNull(daily.part());
        assertEquals(500, daily.page().pageSize());
        assertEquals(LocalDate.of(2026, 12, 2), daily.range().from());
        var source = DailyBarsQuery.from(Map.of("symbols", STOCK, "from", DAY, "to", DAY,
                "projection", "source-tables-v1", "part", "trade_cal", "pageSize", "1", "cursor", "opaque"));
        assertEquals(SourceTable.TRADE_CAL, source.part());
        assertEquals("opaque", source.page().cursor());
        assertEquals(1, source.page().pageSize());
        assertEquals(MinuteBarsQuery.Mode.SNAPSHOT, MinuteBarsQuery.from(Map.of("tradeDate", DAY)).mode());
        assertEquals(List.of(), IndexCatalogQuery.from(Map.of()).symbols());
        assertEquals(IndexKind.SW_L1, IndexDailyQuery.from(Map.of("from", DAY, "to", DAY, "kind", "sw_l1")).kind());
        assertEquals(List.of("T600018.SH"), IndustryMembershipQuery.from(Map.of("symbols", "T600018.SH", "asOf", DAY)).symbols());
    }

    @Test
    void eachQueryRejectsFieldsBelongingToOtherResources() {
        assertThrows(QueryException.class, () -> DailyBarsQuery.from(Map.of("symbols", STOCK, "from", DAY, "to", DAY, "mode", "snapshot")));
        assertThrows(QueryException.class, () -> MinuteBarsQuery.from(Map.of("tradeDate", DAY, "from", DAY)));
        assertThrows(QueryException.class, () -> IndexCatalogQuery.from(Map.of("to", DAY)));
        assertThrows(QueryException.class, () -> IndexDailyQuery.from(Map.of("from", DAY, "to", DAY, "indexCode", "000001.SH")));
        assertThrows(QueryException.class, () -> IndustryMembershipQuery.from(Map.of("asOf", DAY, "kind", "broad")));
    }

    @Test
    void invalidAndAmbiguousInputsAreRejected() {
        assertThrows(QueryException.class, () -> MinuteBarsQuery.from(Map.of("tradeDate", "2026-02-30")));
        assertThrows(QueryException.class, () -> IndexCatalogQuery.from(Map.of("pageSize", "1001")));
        assertThrows(QueryException.class, () -> IndexCatalogQuery.from(Map.of("kind", "")));
        assertThrows(QueryException.class, () -> IndexCatalogQuery.from(Map.of("symbols", STOCK + "," + STOCK)));
        assertThrows(QueryException.class, () -> IndustryMembershipQuery.from(Map.of("asOf", DAY, "indexCode", "")));
        assertThrows(QueryException.class, () -> DailyBarsQuery.from(Map.of("symbols", STOCK, "from", DAY, "to", DAY, "part", "daily")));
    }
}

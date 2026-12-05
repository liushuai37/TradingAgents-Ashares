package cn.tradingagents.marketdata.feed;

import java.net.URI;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class MinutePollingPlanTest {
    private static FeedProperties.Account account(String name, String group, String api, int apiLimit) {
        return new FeedProperties.Account(name, null, group, Set.of(api), 2, 40, 8000,
                50, 10000, Map.of(api, apiLimit));
    }
    private static FeedProperties config(Map<String,String> labels) {
        return new FeedProperties(true, "plan", URI.create("https://api.tushare.pro"), false, 5, 4,
                65536, 3, null, List.of("*"), "unverified", Map.of(
                    "a", account("TEST_A", "shared", "rt_min", 35),
                    "b", account("TEST_B", "shared", "rt_min", 30),
                    "c", account("TEST_C", "independent", "rt_min", 15),
                    "d", account("TEST_D", "solo", "rt_min_daily", 12)),
                List.of(), labels);
    }
    @Test void batchesPerOpenExchangeAndClampsSharedAccountQuotas() {
        var p = MinutePollingPlan.calculate(config(Map.of("rt_min","end","rt_min_daily","start")),
                List.of("a","b","c","d"), false, Map.of("SSE",true,"SZSE",true),
                Map.of("SSE",2320,"SZSE",2905,"BSE",357));
        assertEquals("rt_min", p.api());
        assertEquals(100, p.batchSize());
        assertEquals(54L, p.requestsPerRound());
        assertEquals(12960L, p.requestsPerDay());
        assertEquals(65L, p.minuteCeiling());
        assertEquals(18000L, p.dayCeiling());
        assertEquals(5, p.workers());
        assertEquals(3, p.accounts());
        assertEquals(2, p.quotaGroups());
        assertEquals(357, p.unknownCalendarStocks());
        assertNull(p.venues().get(2).requestsPerRound());
        assertEquals("calendar_incomplete", p.assessment());
    }
    @Test void countsOnlyCredentialedAccountsWithVerifiedMinuteLabels() {
        var p = MinutePollingPlan.calculate(config(Map.of("rt_min_daily","start")), List.of("a","d"),
                true, Map.of("SSE",true,"SZSE",false), Map.of("SSE",100,"SZSE",80));
        assertEquals("rt_min_daily", p.api());
        assertEquals("close_backfill_only", p.mode());
        assertEquals(100L, p.requestsPerRound());
        assertEquals(24000L, p.requestsPerDay());
        assertEquals(12L, p.minuteCeiling());
        assertEquals(8000L, p.dayCeiling());
        assertEquals("insufficient", p.assessment());
        var none = MinutePollingPlan.calculate(config(Map.of("rt_min_daily","end")), List.of("a"),
                false, Map.of("SSE",true), Map.of("SSE",20));
        assertEquals("no_eligible_api", none.assessment());
        assertNull(none.requestsPerRound());
        assertNull(none.minuteCeiling());
    }
    @Test void distinguishesEmptyRegistryFromVerifiedClosureAndSufficientDedicatedQuota() {
        var c = config(Map.of("rt_min","end"));
        var venues = Map.of("SSE",false,"BSE",false,"SZSE",true);
        var empty = MinutePollingPlan.calculate(c,List.of("a"),false,venues,Map.of());
        assertEquals("no_listings", empty.assessment());
        var closed = MinutePollingPlan.calculate(c,List.of("a"),false,venues,Map.of("SSE",45));
        assertEquals("closed", closed.assessment());
        assertEquals(0L, closed.requestsPerRound());
        var open = MinutePollingPlan.calculate(c,List.of("a"),false,venues,Map.of("SZSE",101));
        assertEquals("within_ceiling", open.assessment());
        assertEquals(2L, open.requestsPerRound());
    }
}

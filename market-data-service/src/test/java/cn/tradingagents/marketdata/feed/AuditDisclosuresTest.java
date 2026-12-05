package cn.tradingagents.marketdata.feed;

import cn.tradingagents.marketdata.query.QueryException;
import cn.tradingagents.marketdata.query.bo.AuditDisclosureQuery;
import java.time.LocalDate;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class AuditDisclosuresTest {
    @Test void restrictsRequestsToOneStockAndBoundedAnnouncementDates() {
        var params = new HashMap<>(Map.of("symbol","601398.SH","from","2025-11-02","to","2026-12-06"));
        var query = AuditDisclosureQuery.from(params, true);
        assertEquals("601398.SH", query.symbol());
        params.put("requestId", "audit-20261205T17");
        assertEquals("audit-20261205T17", AuditDisclosureQuery.from(params, false).requestId());
        assertThrows(QueryException.class, () -> AuditDisclosureQuery.from(params, true));
        params.put("from", "2020-01-01");
        assertThrows(QueryException.class, () -> AuditDisclosureQuery.from(params, false));
        params.put("from", "2025-11-02");
        params.put("symbol", "601398.SH,000001.SZ");
        assertThrows(QueryException.class, () -> AuditDisclosureQuery.from(params, false));
    }

    @Test void incompleteOrConflictingOpinionsCannotCertifyCoverage() {
        var end = LocalDate.parse("2026-12-06");
        var task = new FeedTask("tushare","fina_audit","601398.SH",end.minusDays(399),end,"","audit",40);
        assertEquals(Map.of("ts_code","601398.SH","start_date","20251102","end_date","20261206"),task.params("unverified"));
        var raw = Map.of("ts_code","601398.SH","ann_date","20260328","end_date","20251231","audit_result","标准无保留意见");
        assertEquals(List.of(raw),AuditDisclosures.normalize(task,List.of(raw,raw)));
        var changed = new HashMap<>(raw);
        changed.put("audit_result","否定意见");
        assertThrows(IllegalArgumentException.class, () -> AuditDisclosures.normalize(task,List.of(raw,changed)));
        changed.put("audit_result",null);
        assertThrows(IllegalArgumentException.class, () -> AuditDisclosures.normalize(task,List.of(changed)));
        changed.put("audit_result","否定意见");
        changed.put("ann_date","20251001");
        assertThrows(IllegalArgumentException.class, () -> AuditDisclosures.normalize(task,List.of(changed)));
        assertTrue(task.split().isEmpty());
    }
}

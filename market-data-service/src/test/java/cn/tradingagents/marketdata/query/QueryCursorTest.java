package cn.tradingagents.marketdata.query;

import static org.junit.jupiter.api.Assertions.*;

import cn.tradingagents.marketdata.query.bo.MinuteBarsQuery;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class QueryCursorTest {
    private final QueryCursor codec = new QueryCursor(new ObjectMapper(), "a-temporary-key-used-only-by-this-unit-test");

    @Test
    void filterScopeIncludesPrincipalKindPartDatesAndSortedSymbols() {
        var symbols = MinuteBarsQuery.from(Map.of("symbols", "601398.SH,000001.SZ", "tradeDate", "2026-12-02")).symbols();
        assertEquals(List.of("000001.SZ", "601398.SH"), symbols);
        var scope = codec.scope("reader", "daily", symbols, "2006-10-27", "2026-12-02", "daily");
        var claim = new QueryCursor.State("epoch", 19, scope, QueryCursor.Mode.PAGE, List.of("2006-10-30", "2"));
        String token = codec.encode(claim);
        assertEquals(claim, codec.decode(token, scope));
        for (String other : List.of(
                codec.scope("other", "daily", symbols, "2006-10-27", "2026-12-02", "daily"),
                codec.scope("reader", "minutes", symbols, "2006-10-27", "2026-12-02", "daily"),
                codec.scope("reader", "daily", List.of(), "2006-10-27", "2026-12-02", "daily"),
                codec.scope("reader", "daily", symbols, "2006-10-27", "2026-12-01", "daily"),
                codec.scope("reader", "daily", symbols, "2006-10-27", "2026-12-02", "adj_factor"))) {
            assertEquals("CURSOR_SCOPE_MISMATCH", assertThrows(QueryException.class,
                    () -> codec.decode(token, other)).getCode());
        }
        int sig = token.indexOf('.') + 1;
        String modified = token.substring(0, sig) + (token.charAt(sig) == 'A' ? "B" : "A") + token.substring(sig + 1);
        for (String bad : List.of(modified, token + "=", "", "bad", "a".repeat(4097))) {
            assertEquals("INVALID_QUERY", assertThrows(QueryException.class, () -> codec.decode(bad, scope)).getCode());
        }
        assertThrows(IllegalArgumentException.class, () -> new QueryCursor(new ObjectMapper(), "short"));
    }

}

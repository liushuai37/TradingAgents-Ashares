package cn.tradingagents.marketdata.query.bo;

import java.time.LocalTime;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import static cn.tradingagents.marketdata.query.QueryException.invalid;

public record MinuteReceiptQuery(CockpitQuery boundary, String symbol, LocalTime minute) {
    public static MinuteReceiptQuery from(Map<String,String> params) {
        var fields = new HashMap<>(params);
        String code = fields.remove("symbol");
        if (code != null) {
            code = code.toUpperCase(Locale.ROOT);
            if (!code.matches("[0-9]{6}[.](SH|SZ|BJ)") || code.matches("900[0-9]{3}[.]SH|200[0-9]{3}[.]SZ"))
                throw invalid("Expected a full A-share stock code.");
        }
        String hm = fields.remove("minute");
        LocalTime minute = null;
        if (hm != null) {
            if (!hm.matches("09:(3[1-9]|[45][0-9])|10:[0-5][0-9]|11:([0-2][0-9]|30)|13:(0[1-9]|[1-5][0-9])|14:[0-5][0-9]|15:00"))
                throw invalid("Expected a closed session minute in HH:mm.");
            minute = LocalTime.parse(hm);
        }
        return new MinuteReceiptQuery(CockpitQuery.from(fields), code, minute);
    }
}

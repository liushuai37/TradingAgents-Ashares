package cn.tradingagents.marketdata.store;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.nio.file.Path;
import java.time.*;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.springframework.stereotype.Service;

@Service
public class FrozenImporter {
    private static final Set<String> REQUIRED=Set.of("trade_cal","daily","adj_factor");
    private static final Map<String,Set<String>> COLUMNS=Map.of(
        "trade_cal",Set.of("exchange","cal_date","is_open"),
        "daily",Set.of("ts_code","trade_date","open","high","low","close","vol"),
        "adj_factor",Set.of("ts_code","trade_date","adj_factor"),
        "suspend_d",Set.of("ts_code","trade_date","suspend_type","suspend_timing"));
    private final ObjectMapper mapper;
    private final MarketPublisher publisher;

    public FrozenImporter(ObjectMapper mapper,MarketPublisher publisher) {
        this.mapper=mapper;
        this.publisher=publisher;
    }

    public long importFile(Path file) throws IOException {
        JsonNode root=mapper.readTree(file.toFile());
        JsonNode payload=root.required("payload");
        if (!"ashares-daily-hfq/1".equals(payload.required("schema").textValue()))
            throw new IllegalArgumentException("Unsupported snapshot schema");
        Object content=mapper.convertValue(payload,Object.class);
        byte[] canonical=mapper.writer().with(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
                .without(SerializationFeature.INDENT_OUTPUT).writeValueAsBytes(content);
        String digest=MarketPublisher.digest(canonical);
        if (!digest.equals(root.required("data_version").textValue())) throw new IllegalArgumentException("Snapshot digest mismatch");
        Instant retrieved=Instant.parse(root.required("retrieved_at").asText());
        LocalDate from=SourceRows.date(payload.required("start").asText());
        LocalDate to=SourceRows.date(payload.required("end").asText());
        if (from.isAfter(to) || to.atTime(15,0).atZone(SourceRows.SHANGHAI).toInstant().isAfter(Instant.now()))
            throw new IllegalArgumentException("Inverted or unfinished snapshot range");
        String symbol=SourceRows.symbol(payload.required("symbol").asText());
        String source=payload.required("source").asText();
        JsonNode tablesNode=payload.required("tables");
        var tables=new LinkedHashMap<String,List<Map<String,String>>>();
        var quoteDays=new HashSet<LocalDate>();
        var factorDays=new HashSet<LocalDate>();
        var calendar=new TreeMap<LocalDate,Boolean>();
        Iterator<Map.Entry<String,JsonNode>> entries=tablesNode.fields();
        while(entries.hasNext()) {
            var table=entries.next();
            String part=table.getKey();
            if (!COLUMNS.containsKey(part) || !table.getValue().isArray())
                throw new IllegalArgumentException("Invalid snapshot part");
            var rows=new ArrayList<Map<String,String>>();
            for (JsonNode node:table.getValue()) {
                if(!node.isObject() || node.size()!=COLUMNS.get(part).size()) throw new IllegalArgumentException("Invalid frozen field list");
                for (String key:COLUMNS.get(part)) {
                    if (!node.path(key).isTextual()) throw new IllegalArgumentException("Snapshot source cells must preserve strings");
                }
                Map<String,String> row=mapper.convertValue(node,new TypeReference<Map<String,String>>(){});
                boolean isCalendar=part.equals("trade_cal");
                if (isCalendar ? !SourceRows.exchange(symbol).equals(row.get("exchange")) : !symbol.equals(row.get("ts_code")))
                    throw new IllegalArgumentException("Wrong frozen instrument/exchange");
                LocalDate day=SourceRows.date(row.get(isCalendar?"cal_date":"trade_date"));
                if(day.isBefore(from)||day.isAfter(to)) throw new IllegalArgumentException("Frozen row outside date range");
                if(isCalendar && calendar.putIfAbsent(day,"1".equals(row.get("is_open")))!=null ||
                   part.equals("daily") && !quoteDays.add(day) || part.equals("adj_factor") && !factorDays.add(day))
                    throw new IllegalArgumentException("Duplicate frozen market date");
                rows.add(row);
            }
            tables.put(part,rows);
        }
        if (!tables.keySet().containsAll(REQUIRED) || quoteDays.isEmpty()
                || calendar.size()!=ChronoUnit.DAYS.between(from,to)+1 || !factorDays.containsAll(quoteDays)
                || factorDays.stream().anyMatch(day->!Boolean.TRUE.equals(calendar.get(day))))
            throw new IllegalArgumentException("Incomplete frozen calendar, prices or factors");
        var frozen=new MarketPublisher.Frozen(digest,new MarketPublisher.Scope(symbol,from,to),retrieved);
        return publisher.publishFrozen(source,tables,frozen);
    }
}

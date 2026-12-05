package cn.tradingagents.marketdata.query;

import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;

final class IndexQueries {
    private final NamedParameterJdbcTemplate sql;

    IndexQueries(NamedParameterJdbcTemplate sql) { this.sql = sql; }

    private String filter(boolean symbols, boolean kind) {
        return (symbols ? " AND index_code IN (:symbols)" : "") + (kind ? " AND kind=:kind" : "");
    }

    void catalog(QueryPage page, boolean bySymbols, boolean byKind) {
        String where = filter(bySymbols, byKind);
        var keys = page.keys(2);
        if (!keys.isEmpty()) {
            where += " AND (kind,index_code)>(:lastKind,:lastCode)";
            page.bind.addValue("lastKind",keys.get(0)).addValue("lastCode",keys.get(1));
        }
        var rows = sql.query("""
            SELECT c.*,b.source FROM (
                SELECT DISTINCT ON (kind,index_code) * FROM md.index_catalog_rev WHERE release_id<=:w
            """ + where + """
                ORDER BY kind,index_code,release_id DESC
            ) c LEFT JOIN md.source_batch b USING(batch_id)
            WHERE NOT c.is_retracted ORDER BY kind,index_code LIMIT :take
            """, page.bind, (rs,n) -> {
            var row = new LinkedHashMap<String,Object>();
            String kind = rs.getString("kind"), index = rs.getString("index_code");
            row.put("kind",kind);
            row.put("indexCode",index);
            row.put("name",rs.getString("name"));
            row.put("exchange",rs.getString("exchange"));
            row.put("industryCode",rs.getString("industry_code"));
            row.put("releaseId",rs.getLong("release_id"));
            row.put("batchId",rs.getLong("batch_id"));
            row.put("source",rs.getString("source"));
            return new QueryPage.Row(row,List.of(kind,index));
        });
        finish(page,rows);
    }

    void bars(QueryPage page, boolean bySymbols, boolean byKind) {
        String where = filter(bySymbols, byKind);
        var keys = page.keys(3);
        if (!keys.isEmpty()) {
            where += " AND (trade_date,kind,index_code)>(:lastDate,:lastKind,:lastCode)";
            page.bind.addValue("lastDate",LocalDate.parse(keys.get(0))).addValue("lastKind",keys.get(1)).addValue("lastCode",keys.get(2));
        }
        var rows = sql.query("""
            SELECT latest.*,b.source FROM (
                SELECT DISTINCT ON (trade_date,kind,index_code) * FROM md.index_daily_rev
                WHERE release_id<=:w AND trade_date BETWEEN :start AND :end
            """ + where + """
                ORDER BY trade_date,kind,index_code,release_id DESC
            ) latest LEFT JOIN md.source_batch b USING(batch_id)
            WHERE NOT latest.is_retracted ORDER BY trade_date,kind,index_code LIMIT :take
            """,page.bind,(rs,n)-> {
            var row = new LinkedHashMap<String,Object>();
            String day=rs.getString("trade_date"),kind=rs.getString("kind"),index=rs.getString("index_code");
            row.put("tradeDate",day);
            row.put("indexCode",index);
            row.put("kind",kind);
            row.put("open",rs.getString("open_px"));
            row.put("high",rs.getString("high_px"));
            row.put("low",rs.getString("low_px"));
            row.put("close",rs.getString("close_px"));
            row.put("reportedPctChange",rs.getString("source_pct_change"));
            row.put("volume",rs.getString("source_volume"));
            row.put("amount",rs.getString("source_amount"));
            row.put("priceUnit","index_points");
            row.put("volumeUnit",rs.getString("volume_unit"));
            row.put("amountUnit",rs.getString("amount_unit"));
            row.put("releaseId",rs.getLong("release_id"));
            row.put("batchId",rs.getLong("batch_id"));
            row.put("source",rs.getString("source"));
            return new QueryPage.Row(row,List.of(day,kind,index));
        });
        finish(page,rows);
    }

    void members(QueryPage page, boolean bySymbols, boolean byIndex) {
        String where = (bySymbols ? " AND i.symbol IN (:symbols)" : "") + (byIndex ? " AND m.index_code=:index" : "");
        var keys = page.keys(4);
        if (!keys.isEmpty()) {
            where += " AND (m.classification_version,m.index_code,i.symbol,m.effective_from)>(:lastClass,:lastCode,:lastStock,:lastDate)";
            page.bind.addValue("lastClass",keys.get(0)).addValue("lastCode",keys.get(1))
                    .addValue("lastStock",keys.get(2)).addValue("lastDate",LocalDate.parse(keys.get(3)));
        }
        var rows = sql.query("""
            SELECT latest.*,b.source FROM (
                SELECT DISTINCT ON (m.classification_version,m.index_code,i.symbol,m.effective_from)
                       m.*,m.payload->>'is_new' AS source_is_new,i.symbol FROM md.industry_member_rev m JOIN md.instrument i USING(instrument_id)
                WHERE m.release_id<=:w AND m.effective_from<=:end
            """ + where + """
                ORDER BY m.classification_version,m.index_code,i.symbol,m.effective_from,m.release_id DESC
            ) latest LEFT JOIN md.source_batch b USING(batch_id)
            WHERE NOT is_retracted AND (effective_to IS NULL OR effective_to>:start)
            ORDER BY classification_version,index_code,symbol,effective_from LIMIT :take
            """,page.bind,(rs,n)->{
            var row = new LinkedHashMap<String,Object>();
            String series=rs.getString("classification_version"),index=rs.getString("index_code");
            String stock=rs.getString("symbol"),from=rs.getString("effective_from");
            row.put("classificationVersion",series);
            row.put("indexCode",index);
            row.put("symbol",stock);
            row.put("effectiveFrom",from);
            row.put("effectiveToExclusive",rs.getString("effective_to"));
            row.put("sourceIsNew",rs.getString("source_is_new"));
            row.put("batchId",rs.getLong("batch_id"));
            row.put("releaseId",rs.getLong("release_id"));
            row.put("source",rs.getString("source"));
            return new QueryPage.Row(row,List.of(series,index,stock,from));
        });
        finish(page,rows);
    }

    private void finish(QueryPage page,List<QueryPage.Row> rows) {
        page.result.put("unitMappingVersion","tushare-index-v1");
        page.result.put("coverage",Map.of("status",rows.isEmpty()?"unpublished":"observed_only"));
        page.finish(rows, QueryCursor.Mode.PAGE, false);
    }
}

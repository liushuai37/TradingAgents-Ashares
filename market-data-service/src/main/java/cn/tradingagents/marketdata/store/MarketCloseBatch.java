package cn.tradingagents.marketdata.store;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.sql.Date;
import java.time.LocalDate;
import java.util.*;
import java.util.zip.GZIPInputStream;
import org.springframework.jdbc.core.JdbcTemplate;

/** One complete single-date source packet, checked against the directory under the publication head lock. */
record MarketCloseBatch(String dataset, LocalDate date, String job, String request, List<Map<String,String>> raw) {
    record Venue(int listed,int included,int unmatched,boolean catalogVerified) {}
    record Selection(List<Map<String,String>> included, Map<String,List<String>> listed, Map<String,Venue> venues) {}

    private static boolean eligibleCode(String code) {
        return code.matches("[0-9]{6}\\.(SH|SZ|BJ)") && !code.matches("900[0-9]{3}\\.SH|200[0-9]{3}\\.SZ");
    }

    Selection select(JdbcTemplate db, String source, ObjectMapper mapper) {
        var listed=new TreeMap<String,List<String>>();
        Map<String,String> bySymbol=new HashMap<>();
        for(String venue:List.of("SH","SZ","BJ")) listed.put(venue,new ArrayList<>());
        db.query("""
            with latest as (select distinct on(instrument_id) * from md.instrument_listing_rev
                order by instrument_id,release_id desc)
            select i.symbol from latest l join md.instrument i using(instrument_id)
            where not l.is_retracted and l.list_date<=? and (l.delist_date is null or l.delist_date>=?)
            order by i.symbol
            """,r->{
            String symbol=r.getString(1);
            if(eligibleCode(symbol)) {
                String venue=symbol.substring(7); listed.get(venue).add(symbol); bySymbol.put(symbol,venue);
            }
        },date,date);
        var included=new ArrayList<Map<String,String>>();
        var counts=new HashMap<String,Integer>();
        var unmatched=new HashMap<String,Set<String>>();
        for(var row:raw) {
            String symbol=row.get("ts_code"),venue=bySymbol.get(symbol);
            if(venue!=null) {
                included.add(row);
                counts.merge(venue,1,Integer::sum);
            } else if(symbol.matches("(60[0-9]{4}|68[89][0-9]{3})\\.SH|(00[0-3][0-9]{3}|30[0-9]{4})\\.SZ|[489][0-9]{5}\\.BJ")) {
                unmatched.computeIfAbsent(symbol.substring(7),k->new HashSet<>()).add(symbol);
            }
        }
        var verified=directoryMembers(db,source,mapper);
        var venues=new LinkedHashMap<String,Venue>();
        listed.forEach((v,stocks)->{
            int missing=unmatched.getOrDefault(v,Set.of()).size();
            venues.put(v,new Venue(stocks.size(),counts.getOrDefault(v,0),missing,
                    !stocks.isEmpty() && missing==0 && new HashSet<>(stocks).equals(verified.get(SourceRows.exchange("000000."+v)))));
        });
        return new Selection(included,listed,venues);
    }

    /** Compare the directory actually in use with a complete observed snapshot, including historical delistings. */
    private Map<String,Set<String>> directoryMembers(JdbcTemplate db,String source,ObjectMapper mapper) {
        Map<String,Set<String>> members=new HashMap<>();
        Set<String> incomplete=new HashSet<>();
        db.query("""
            with packets as (
              select split_part(j.scope,':',1) venue,j.scope,j.round,j.from_day,b.batch_id
              from md.feed_job j join md.feed_attempt a on a.job_key=j.job_key and a.outcome='ok'
              join md.source_batch b on b.feed_attempt_id=a.attempt_id and b.endpoint='stock_basic'
              where j.source=? and j.api='stock_basic' and j.state='done' and j.from_day>=?
                and split_part(j.scope,':',2) in ('L','D','P')
            ), recent as (
              select distinct on(venue) venue,from_day,round from packets group by venue,from_day,round
              having count(distinct scope)=3 order by venue,from_day desc,round desc
            )
            select p.venue,b.payload_gzip from packets p join recent using(venue,from_day,round)
            join md.source_batch b using(batch_id)
            """,r->{
            String venue=r.getString(1);
            var expected=members.computeIfAbsent(venue,k->new HashSet<>());
            byte[] packet=r.getBytes(2);
            if(packet==null){incomplete.add(venue); return;}
            try(var in=new GZIPInputStream(new ByteArrayInputStream(packet))) {
                for(var row:mapper.readTree(in)) {
                    String code=row.path("ts_code").asText("");
                    if(!eligibleCode(code)) continue;
                    String first=row.path("list_date").asText(""), last=row.path("delist_date").asText("");
                    if(first.isBlank() || (last.isBlank() && row.path("list_status").asText("").equals("D"))) {
                        incomplete.add(venue); continue;
                    }
                    if(!SourceRows.date(first).isAfter(date) && (last.isBlank() || !SourceRows.date(last).isBefore(date)))
                        expected.add(code);
                }
            } catch(IOException | java.time.DateTimeException ex) {incomplete.add(venue);}
        },source,date);
        incomplete.forEach(members::remove);
        return members;
    }

    void save(JdbcTemplate db,String source,Selection selected,long water,String rawJson,String venueJson) {
        db.update("""
            insert into md.market_close_receipt(job_key,attempt_id,source,dataset,trade_date,request_id,
                epoch,release_id,received_rows,included_rows,excluded_rows,catalog_count,raw_rows,digest,venue_counts)
            select ?,current_setting('md.feed_attempt_id')::bigint,?,?,?,?,epoch,?,?,?,?,?,?::jsonb,
                encode(sha256(convert_to(?,'UTF8')),'hex'),?::jsonb from md.publish_head where singleton
            """,job,source,dataset,Date.valueOf(date),request,water,raw.size(),selected.included.size(),
                raw.size()-selected.included.size(),selected.listed.values().stream().mapToInt(List::size).sum(),rawJson,rawJson,venueJson);
    }
}

package cn.tradingagents.marketdata.store;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.sql.Timestamp;
import java.time.*;
import java.util.*;
import java.util.zip.GZIPOutputStream;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

@Service
public class MarketPublisher {
    private final JdbcTemplate db;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;
    private final FactWriter facts;
    private final Archives archives;

    public MarketPublisher(JdbcTemplate db,ObjectMapper mapper,PlatformTransactionManager transactions) {
        this.db=db;
        this.mapper=mapper;
        this.tx=new TransactionTemplate(transactions);
        tx.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        this.facts=new FactWriter(db);
        this.archives=new Archives(db);
    }

    record Scope(String symbol,LocalDate from,LocalDate to) {}
    record Frozen(String digest,Scope scope,Instant originalRetrieval) {}
    private record Batch(String endpoint,String dataset,LocalDate minuteDay,String staged,byte[] gzip,String digest,
                         int count,Instant received,Instant validated,Scope authoritative) {}

    public long publish(String source,String endpoint,List<Map<String,String>> rows) {
        return publish(source,endpoint,rows,()->{});
    }

    /** The guard executes in the publication transaction and can fence/complete the caller's job lease. */
    public long publish(String source,String endpoint,List<Map<String,String>> rows,Runnable guard) {
        return commit(source,prepare(endpoint,rows,null),guard,null);
    }

    public long publishSuspensions(String source,String symbol,LocalDate from,LocalDate to,
                                   List<Map<String,String>> rows,Runnable guard) {
        if (from.isAfter(to)) throw new IllegalArgumentException("Inverted suspension scope");
        Scope scope=new Scope(SourceRows.symbol(symbol),from,to);
        return commit(source,prepare("suspend_d",rows,scope),guard,null);
    }

    long publishFrozen(String source,Map<String,List<Map<String,String>>> tables,Frozen frozen) {
        List<Batch> batches=new ArrayList<>();
        tables.forEach((endpoint,rows)->batches.addAll(prepare(endpoint,rows,
            endpoint.equals("suspend_d") ? frozen.scope : null)));
        return commit(source,batches,()->{},frozen);
    }

    private List<Batch> prepare(String endpoint,List<Map<String,String>> rows,Scope scope) {
        String dataset=SourceRows.dataset(endpoint);
        Instant received=Instant.now();
        // A minute audit batch belongs to one day, so retention never erases another day's provenance.
        Map<String,Map<List<String>,SourceRows.Row>> groups=new TreeMap<>();
        List<Map<String,String>> auditRows=new ArrayList<>();
        for (Map<String,String> input:rows) {
            var row=SourceRows.parse(dataset,input,received);
            if (scope!=null && (!scope.symbol.equals(row.symbol()) || LocalDate.parse(row.day()).isBefore(scope.from)
                    || LocalDate.parse(row.day()).isAfter(scope.to))) {
                throw new IllegalArgumentException("Row outside authoritative scope");
            }
            String group=dataset.equals("minute") ? row.day() : "";
            Map<List<String>,SourceRows.Row> distinct=groups.computeIfAbsent(group,k->new LinkedHashMap<>());
            var prev=distinct.putIfAbsent(List.of(row.symbol(),row.day(),row.row_key()),row);
            if (prev!=null && !prev.equals(row)) throw new IllegalArgumentException("Conflicting rows for one source key");
        }
        if (groups.isEmpty()) groups.put("",Map.of());
        List<Batch> batches=new ArrayList<>();
        for (var group:groups.entrySet()) {
            auditRows.clear();
            for (var row:group.getValue().values()) {
                Map<String,String> record=new LinkedHashMap<>(row.payload());
                if (row.is_retracted()) record.put("is_retracted","true");
                auditRows.add(record);
            }
            byte[] bytes=json(auditRows).getBytes(StandardCharsets.UTF_8);
            batches.add(new Batch(endpoint,dataset,group.getKey().isEmpty()?null:LocalDate.parse(group.getKey()),
                json(group.getValue().values()),gzip(bytes),digest(bytes),group.getValue().size(),received,Instant.now(),scope));
        }
        return batches;
    }

    private long commit(String source,List<Batch> batches,Runnable guard,Frozen frozen) {
        return commit(source,batches,guard,frozen,null);
    }

    public long publishMarketClose(String source,String dataset,LocalDate day,String job,String request,
                                   List<Map<String,String>> raw,Runnable guard) {
        return commit(source,List.of(),guard,null,new MarketCloseBatch(dataset,day,job,request,raw));
    }

    private long commit(String source,List<Batch> batches,Runnable guard,Frozen frozen,MarketCloseBatch close) {
        if (source==null || source.isBlank() || source.length()>120) throw new IllegalArgumentException("Invalid source name");
        Objects.requireNonNull(guard);
        long watermark=Objects.requireNonNull(tx.execute(status->{
            long previous=lockHead();
            guard.run();
            if (frozen!=null) {
                var prior=db.queryForList("SELECT release_id FROM md.frozen_import WHERE snapshot_id=?",Long.class,frozen.digest);
                if (!prior.isEmpty()) return prior.get(0);
            }
            facts.createStage();
            var selection=close==null ? null : close.select(db,source,mapper);
            var incoming=close==null ? batches : prepare(close.dataset(),selection.included(),null);
            boolean trackCorrections=frozen==null && close==null && incoming.stream().anyMatch(b->changesArchive(b.dataset));
            if (trackCorrections) db.execute("""
                CREATE TEMP TABLE md_refresh_keys(symbol text,trade_date date,PRIMARY KEY(symbol,trade_date))
                ON COMMIT DROP
                """);
            long release=Math.addExact(previous,1L);
            int changes=0;
            for (Batch batch:incoming) {
                facts.stage(batch.staged);
                if(close!=null) facts.mergeClosingFacts();
                if (batch.authoritative!=null) {
                    Scope s=batch.authoritative;
                    facts.retractMissing(s.symbol,s.from,s.to);
                }
                if (batch.minuteDay!=null) requireOpenDay(batch.minuteDay);
                int count=facts.keepChanged(source);
                long batchId=db.queryForObject("""
                    INSERT INTO md.source_batch(source,endpoint,received_at,validated_at,release_id,row_count,digest,payload_gzip,minute_day)
                    VALUES (?,?,?,?,?,?,?,?,?) RETURNING batch_id
                    """,Long.class,source,batch.endpoint,Timestamp.from(batch.received),Timestamp.from(batch.validated),
                    count==0?previous:release,batch.count,batch.digest,batch.gzip,batch.minuteDay);
                if (count!=0) {
                    facts.write(batch.dataset,source,release,batchId,Timestamp.from(batch.received),Timestamp.from(batch.validated));
                    if (trackCorrections && changesArchive(batch.dataset)) archives.stageCorrections();
                    changes=Math.addExact(count,changes);
                }
            }
            if (trackCorrections) changes+=archives.refresh(release);
            if(close!=null && changesArchive(close.dataset())) {
                for(var entry:selection.listed().entrySet()) if(!entry.getValue().isEmpty())
                    changes+=archives.update(SourceRows.exchange("000000."+entry.getKey()),close.date(),close.date(),
                        json(entry.getValue()),release);
            }
            if (frozen!=null) {
                Scope scope=frozen.scope;
                changes+=archives.update(SourceRows.exchange(scope.symbol),scope.from,scope.to,json(List.of(scope.symbol)),release);
            }
            long committed=finish(previous,changes);
            if(close!=null) {
                String packet=json(close.raw().stream().map(TreeMap::new).toList());
                close.save(db,source,selection,committed,packet,json(selection.venues()));
            }
            if (frozen!=null) {
                db.update("""
                    INSERT INTO md.frozen_import(snapshot_id,symbol,range_start,range_end,source,original_retrieved_at,release_id)
                    VALUES (?,?,?,?,?,?,?)
                    """,frozen.digest,frozen.scope.symbol,frozen.scope.from,frozen.scope.to,source,Timestamp.from(frozen.originalRetrieval),committed);
            }
            return committed;
        }));
        observe(watermark);
        if(close!=null) tx.executeWithoutResult(status->db.update("""
            update md.market_close_receipt set available_at=clock_timestamp() where job_key=? and available_at is null
            """,close.job()));
        return watermark;
    }

    private static boolean changesArchive(String dataset) {
        return dataset.equals("daily") || dataset.equals("adj_factor") || dataset.equals("suspend_d") || dataset.equals("trade_cal");
    }

    private long lockHead() {
        return db.queryForObject("SELECT release_id FROM md.publish_head WHERE singleton FOR UPDATE",Long.class);
    }

    private long finish(long previous,int changes) {
        if (changes==0) return previous;
        long release=Math.addExact(previous,1);
        db.update("INSERT INTO md.publication(release_id,changed_rows) VALUES (?,?)",release,changes);
        db.update("UPDATE md.publish_head SET release_id=? WHERE singleton",release);
        return release;
    }

    /** First durable observation AFTER commit. Safe to retry after a crash between commit and this call. */
    public Instant observe(long release) {
        return tx.execute(status->{
            db.update("UPDATE md.publication SET visibility_observed_at=clock_timestamp() WHERE release_id=? AND visibility_observed_at IS NULL",release);
            return db.queryForObject("SELECT visibility_observed_at FROM md.publication WHERE release_id=?",Timestamp.class,release).toInstant();
        });
    }

    /** Repairs the crash window between a committed write and its post-commit observation. */
    @Scheduled(fixedDelayString="${market.visibility-recovery-ms:5000}")
    public void recoverVisibility() {
        tx.executeWithoutResult(status->{
            db.update("""
            WITH pending AS (
              SELECT release_id FROM md.publication WHERE visibility_observed_at IS NULL
              ORDER BY release_id LIMIT 512 FOR UPDATE SKIP LOCKED
            )
            UPDATE md.publication p SET visibility_observed_at=clock_timestamp()
            FROM pending WHERE p.release_id=pending.release_id
            """);
            db.update("""
                UPDATE md.minute_day SET expiry_observed_at=clock_timestamp()
                WHERE state='expired' AND expiry_observed_at IS NULL
                """);
            db.update("""
                WITH pending AS (SELECT attempt_id FROM md.feed_minute_recovery WHERE visibility_observed_at IS NULL
                                 ORDER BY attempt_id LIMIT 512 FOR UPDATE SKIP LOCKED)
                UPDATE md.feed_minute_recovery r SET visibility_observed_at=clock_timestamp()
                FROM pending p WHERE r.attempt_id=p.attempt_id
                """);
            db.update("""
                with pending as (select job_key from md.market_close_receipt where available_at is null
                                 order by attempt_id limit 128 for update skip locked)
                update md.market_close_receipt r set available_at=clock_timestamp()
                from pending p where r.job_key=p.job_key
                """);
        });
    }

    /** Offline operator action after restoring the DB; previously issued cursors must expire. */
    public UUID rotateEpoch() {
        return tx.execute(status->db.queryForObject(
            "UPDATE md.publish_head SET epoch=gen_random_uuid() WHERE singleton RETURNING epoch",UUID.class));
    }

    private void requireOpenDay(LocalDate day) {
        db.update("INSERT INTO md.minute_day(trade_date,state) VALUES (?,'open') ON CONFLICT DO NOTHING",day);
        String state=db.queryForObject("SELECT state FROM md.minute_day WHERE trade_date=? FOR UPDATE",String.class,day);
        if (!"open".equals(state)) throw new IllegalStateException("Minute day is " + state);
        // Catalog verification and DDL only on the first use (the head lock serializes all publishers).
        if (!Boolean.TRUE.equals(db.queryForObject("SELECT to_regclass('md.minute_change_' || to_char(?::date,'YYYYMMDD')) IS NOT NULL",Boolean.class,day))) {
            db.queryForList("SELECT md.create_minute_change_partition(?::date)",day);
        }
    }

    public long archiveDay(String exchange,LocalDate day,List<String> expectedSymbols) {
        List<String> symbols=expectedSymbols.stream().map(SourceRows::symbol).distinct().sorted().toList();
        if (symbols.isEmpty() || symbols.stream().anyMatch(s->!SourceRows.exchange(s).equals(exchange)))
            throw new IllegalArgumentException("Invalid archive universe");
        long committed=Objects.requireNonNull(tx.execute(status->{
            long previous=lockHead();
            boolean known=Boolean.TRUE.equals(db.queryForObject("""
                SELECT EXISTS(SELECT FROM md.fact_head WHERE dataset='trade_cal' AND symbol=? AND trade_date=? AND NOT is_retracted)
                """,Boolean.class,exchange,day));
            if (!known) throw new IllegalStateException("Missing trading calendar");
            if (day.atTime(15,0).atZone(SourceRows.SHANGHAI).toInstant().isAfter(Instant.now()))
                throw new IllegalStateException("Session has not closed");
            String universe=json(symbols);
            facts.register("SELECT value FROM jsonb_array_elements_text(?::jsonb)",universe);
            return finish(previous,archives.update(exchange,day,day,universe,previous+1));
        }));
        observe(committed);
        return committed;
    }

    public void sealMinutes(LocalDate day) {
        tx.executeWithoutResult(status->archives.seal(day,lockHead()));
    }

    public void expireMinutes(LocalDate day) {
        tx.executeWithoutResult(status->{
            lockHead();
            var states=db.queryForList("SELECT state FROM md.minute_day WHERE trade_date=? FOR UPDATE",String.class,day);
            if (states.isEmpty() || states.get(0).equals("open"))
                throw new IllegalStateException("Seal the trading day before expiring it");
            db.update("UPDATE md.minute_day SET state='expired' WHERE trade_date=?",day);
            db.update("DELETE FROM md.minute_change WHERE trade_date=?",day);
        });
        // The expiry flag is committed first. A stopped cleanup can be called again; writes stay fenced.
        db.update("""
            UPDATE md.minute_day SET expiry_observed_at=clock_timestamp()
            WHERE trade_date=? AND expiry_observed_at IS NULL
            """,day);
        for(int bucket=0;bucket<128;bucket++) {
            final int shard=bucket;
            tx.executeWithoutResult(status->db.update("DELETE FROM md.minute_rev WHERE shard_id=? AND trade_date=?",shard,day));
        }
        tx.executeWithoutResult(status->{
            db.update("DELETE FROM md.fact_head WHERE dataset='minute' AND trade_date=?",day);
            db.update("UPDATE md.source_batch SET payload_gzip=NULL WHERE minute_day=? AND payload_gzip IS NOT NULL",day);
        });
    }

    private String json(Object value) {
        try { return mapper.writeValueAsString(value); }
        catch(JsonProcessingException e){ throw new IllegalArgumentException("Invalid market row",e); }
    }

    static String digest(byte[] bytes) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)); }
        catch(NoSuchAlgorithmException e){ throw new IllegalStateException(e); }
    }

    private static byte[] gzip(byte[] data) {
        try {
            var output=new ByteArrayOutputStream();
            try(var compressed=new GZIPOutputStream(output)){ compressed.write(data); }
            return output.toByteArray();
        } catch(IOException e){ throw new UncheckedIOException(e); }
    }
}

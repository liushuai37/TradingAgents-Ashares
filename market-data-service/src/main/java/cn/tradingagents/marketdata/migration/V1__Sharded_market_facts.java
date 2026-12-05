package cn.tradingagents.marketdata.migration;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.zip.CRC32;
import org.flywaydb.core.api.migration.BaseJavaMigration;
import org.flywaydb.core.api.migration.Context;
import org.springframework.core.io.ClassPathResource;
import org.springframework.stereotype.Component;

/** Reuse the standalone SQL attached to the design; Flyway owns its outer transaction. */
@Component
public class V1__Sharded_market_facts extends BaseJavaMigration {
    private final String script;

    public V1__Sharded_market_facts() throws IOException {
        script = new ClassPathResource("bootstrap/market-data-shards-v1.sql")
                .getContentAsString(StandardCharsets.UTF_8).replace("\r\n", "\n");
    }

    @Override
    public Integer getChecksum() {
        CRC32 crc = new CRC32();
        crc.update(script.getBytes(StandardCharsets.UTF_8));
        return (int) crc.getValue();
    }

    @Override
    public void migrate(Context context) throws Exception {
        int start = script.indexOf("\nBEGIN;\n");
        int end = script.lastIndexOf("\nCOMMIT;");
        if (start < 0 || end <= start || !script.substring(end).strip().equals("COMMIT;")) {
            throw new IllegalStateException("Unexpected standalone schema transaction boundaries");
        }
        try (var statement = context.getConnection().createStatement()) {
            statement.execute(script.substring(start + "\nBEGIN;\n".length(), end));
        }
    }
}

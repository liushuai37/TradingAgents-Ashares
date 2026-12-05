package cn.tradingagents.marketdata.query;

import java.util.Map;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;

public final class PublicationVisibility {
    private PublicationVisibility() {}

    public static Map<String,Object> head(NamedParameterJdbcTemplate sql, MapSqlParameterSource bind) {
        return sql.queryForMap("""
            SELECT h.epoch::text,p.release_id,p.visibility_observed_at FROM md.publish_head h CROSS JOIN LATERAL (
                SELECT min(release_id) AS blocked FROM md.publication WHERE release_id<=h.release_id
                  AND (visibility_observed_at IS NULL OR visibility_observed_at>:known)
            ) fence CROSS JOIN LATERAL (
                SELECT max(release_id) release_id,max(visibility_observed_at) visibility_observed_at FROM md.publication
                WHERE release_id<=h.release_id AND (fence.blocked IS NULL OR release_id<fence.blocked)
            ) p WHERE singleton
            """,bind);
    }
}

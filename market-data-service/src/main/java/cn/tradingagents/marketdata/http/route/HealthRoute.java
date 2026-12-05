package cn.tradingagents.marketdata.http.route;

import cn.tradingagents.marketdata.http.MarketHttpComponent;
import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;

@MarketHttpComponent
final class HealthRoute extends MarketRoute {
    private final JdbcTemplate jdbc;

    HealthRoute(JdbcTemplate jdbc) {
        super(Method.GET, "/health");
        this.jdbc = jdbc;
    }

    @Override
    public Object handle(Map<String, String> parameters) {
        jdbc.queryForObject("select 1", Integer.class);
        return Map.of("status", "UP");
    }
}

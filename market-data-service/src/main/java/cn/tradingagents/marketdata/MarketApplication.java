package cn.tradingagents.marketdata;

import cn.tradingagents.marketdata.http.MarketHttpProperties;
import cn.tradingagents.marketdata.store.FrozenImporter;
import cn.tradingagents.marketdata.store.MarketPublisher;
import java.nio.file.Path;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@EnableScheduling
public class MarketApplication {
    public static void main(String[] args) throws java.io.IOException {
        if (args.length > 0 && !args[0].startsWith("--")) {
            boolean importing = "import-snapshot".equals(args[0]) && args.length == 2;
            boolean rotating = "rotate-epoch".equals(args[0]) && args.length == 1;
            if (!importing && !rotating) throw new IllegalArgumentException("Usage: import-snapshot PATH | rotate-epoch");
            try (var app = SpringApplication.run(MarketApplication.class,
                    "--" + MarketHttpProperties.ENABLED + "=false", "--market.feed.enabled=false",
                    "--spring.main.keep-alive=false")) {
                if (importing) {
                    long release = app.getBean(FrozenImporter.class).importFile(Path.of(args[1]));
                    System.out.println("Imported market snapshot at release " + release);
                } else {
                    System.out.println("Restored database epoch: " + app.getBean(MarketPublisher.class).rotateEpoch());
                }
            }
            return;
        }
        SpringApplication.run(MarketApplication.class, args);
    }
}

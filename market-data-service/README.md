# A 股共享行情服务

该模块是一个可单独启动的 Spring Boot 3 应用。Boot 管理配置、Bean 生命周期、Jackson、JDBC 连接池及事务，Flyway 管理迁移。HTTP 服务端和 TuShare 客户端直接使用 Reactor Netty 的 `HttpServer` 和 `HttpClient`。PostgreSQL 17 保存事实、修订、任务和发布水位。Redis 是后续可选的热点缓存，接入时由 Boot 管理 `spring-boot-starter-data-redis`。[HTML 架构设计](../docs/market-data-service-architecture.html)

## Windows 本地运行

在仓库根目录执行。需要 JDK 17 或更高版本、Maven 3.6.3 或更高版本，以及一个由应用账号拥有的空 PostgreSQL 17 数据库。示例库名和用户名均为 `marketdata`。首次启动会在该库建立 `md` schema、512 张事实分表和共享目录、发布表。数据库密码通过本机安全配置注入 `MARKET_DB_PASSWORD`。给 `MARKET_CURSOR_SECRET` 配置一个跨重启保持一致、至少 32 字节的随机密钥。

```powershell
mvn.cmd -f market-data-service/pom.xml package
$env:MARKET_DB_URL = 'jdbc:postgresql://127.0.0.1:5432/marketdata'
$env:MARKET_DB_USER = 'marketdata'
$jar = 'market-data-service/target/market-data-service-0.1.0.jar'
java -jar $jar
```

默认监听本机 `127.0.0.1:8091`。可用 `MARKET_BIND_HOST` 和 `MARKET_PORT` 修改。绑定外部地址时设置 `MARKET_READ_TOKEN`，客户端使用同一值作为 Bearer 凭据。上游采集默认关闭，可先独立验证导入和查询。

## 工商银行验证

在已设置相同数据库与游标签名密钥的 PowerShell 中，导入既有冻结样本。导入器核对原文件摘要后在一个事务内发布。重复导入相同内容复用已发布事实。

```powershell
$jar = 'market-data-service/target/market-data-service-0.1.0.jar'
java -jar $jar import-snapshot .research/market-research/icbc-20261202/snapshot.json
Invoke-RestMethod 'http://127.0.0.1:8091/health'
$page = Invoke-RestMethod 'http://127.0.0.1:8091/v1/market/daily-bars?symbols=601398.SH&from=2026-12-02&to=2026-12-02'
$page.rows
```

截至 2026-12-02，工行落在 069 桶。冻结样本有 4,863 根日线、4,885 条复权因子、29 条停复牌记录。最后一日收盘 9.10 元，因子 2.60。研究端设置 `MARKET_DATA_URL` 后可按同一发布版本跨页导出并重放。输出文件选用新的路径。

```powershell
$env:MARKET_DATA_URL = 'http://127.0.0.1:8091'
.\.venv\Scripts\python.exe -m market_research.data fetch --check-suspensions --symbol 601398.SH --start 2006-10-27 --end 2026-12-02 --output .research/icbc-shared-export.json
```

完整样本的内容摘要为 `63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27`。Java API 的 `dataVersion` 标记数据库的 epoch 和发布水位，Python 的 `data_version` 标记导出内容的 SHA-256。已有研究端的 TypeScript A 股日线适配器同样支持 `MARKET_DATA_URL`。

## 多账号 TuShare

将下列示例保存到本机 `.research/market-feed.yml`，将两个环境变量分别绑定到该来源授权的凭据。示例让两个账号共享同一个额度组，配置数值应按实际授权调整。独立额度可使用不同的 `quota-group`。只有列入账号 `apis` 的接口才能分配给该账号。

```yaml
market:
  feed:
    enabled: true
    endpoint: https://api.tushare.pro
    source: tushare-pro
    symbols: ["601398.SH"]
    parallelism: 2
    accounts:
      primary:
        token-ref: TUSHARE_PRIMARY_TOKEN
        quota-group: shared
        group-per-minute: 30
        group-per-day: 10000
        apis: [stock_basic, trade_cal, daily, adj_factor, suspend_d]
      secondary:
        token-ref: TUSHARE_SECONDARY_TOKEN
        quota-group: shared
        group-per-minute: 30
        group-per-day: 10000
        apis: [stock_basic, trade_cal, daily, adj_factor, suspend_d]
```

```powershell
java -jar market-data-service/target/market-data-service-0.1.0.jar --spring.config.additional-location=file:.research/market-feed.yml
```

将 `symbols` 配为 `["*"]` 可按历史在市范围采集，默认回补三年。按授权添加 `index_basic`、`index_daily`、`index_classify`、`sw_daily` 和 `index_member_all` 启用宽基及申万一级行业数据。分钟采集须先用供应商样本核准时间戳指向分钟开始还是结束，再设置 `minute-label: start` 或 `end` 并声明实际授权的分钟接口。默认 `unverified`。调度器按账号与共享组核算配额，把任务租约和失败原因写入 PostgreSQL。

如果实时、当日回补和历史分钟的时间标签不同，可在 `market.feed.minute-labels` 中分别设置 `rt_min`、`rt_min_daily`、`stk_mins`。对接兼容服务时，请为该来源单独设置 `endpoint`、`source` 和对应的账号引用。

## 持仓审计披露

需要此来源时，在已授权账号的 `apis` 中加入 `fina_audit`。研究服务按真实持仓提交单股查询。通过 `POST /v1/market/audit-disclosures?symbol=601398.SH&from=2025-11-02&to=2026-12-06` 可提交同类任务。日期按公告日，单次最多 730 个自然日，同股同范围在同一 UTC 小时内幂等。通过同参数的 GET 读取最近一次请求，指定返回的 `requestId` 可读取原回执。查询成功时有 `availableAt`、完整行数组及内容摘要；成功空表、缺少授权与失败会分别呈现。正式轮询使用 400 日窗口。[存储与工行实测](../docs/market-data-service-architecture.html#audit-disclosures)

## 日终增量任务

### 按交易日采集全市场收盘截面

在单日收盘（北京时间 16:05）后，可提交 `POST /v1/market/market-close?dataset=daily&date=2026-12-02`。接口按单日调用 `daily`、`stk_limit` 或 `suspend_d` 中指定的一项，复用该来源的账号授权和队列额度。按股的定时任务仍独立记录执行进度。全市场配置（`symbols: ["*"]`）启用常规定时采集时，系统在 16:05 后按已发布的沪深北交易日历为最近已收盘开市日安排各一份已授权截面任务。收盘前重启或遇到休市日时检查最近开市日。当天成功或待处理的人工批次会被复用。仅补采模式通过 `market.feed.close-backfill-only=true` 启用，只领取显式提交的全市场请求。

同股与全市场请求在同一来源、接口和日期重叠时串行发布。同一天相同接口在一个 UTC 小时内共用一个请求。通过相同参数 GET 查询，添加返回的 `requestId` 可复查那次回执。

成功回执的 `receivedRows`、`rowCount`、`excludedRows` 分别表示上游返回、按交易日有效 A 股目录纳入和仅保留在原包中的行数。`venueCounts` 按 SH/SZ/BJ 展示有效目录数、纳入行数、未能匹配的疑似 A 股证券数和目录核验状态。`catalogVerified` 需要同一来源在该收盘日或之后取得该交易所同批次上市、退市、暂停上市目录的完整回执。系统解压三组真实目录原包，按上市与退市日期重建证券集合，逐股核对本次使用的目录，并检查疑似 A 股漏项。`state=complete` 说明本次上游包完整，实际报价覆盖须结合目录、停牌和缺失数核对。涨跌停价格源可能包含其他品种。停复牌只采用提供方明确的事件；单只股票当日全日停牌要求有 S 且无日内时段或复牌矛盾记录。

原始行、摘要、实际采集尝试与发布水位保存在 `md.market_close_receipt`。相同内容可沿用原行情水位，新回执的 `availableAt` 在事务提交后独立记录以供历史回看。可以补充已有事实缺少的字段，同键已知价格或数量冲突会拒绝此次发布。截断或上游声明后续页的响应不发布。当前数据源的单次上限分别为日线 6,000、涨跌停 5,800、停复牌 5,000。 [日线](https://tushare.pro/document/2?doc_id=27) · [涨跌停价格](https://tushare.pro/document/2?doc_id=183) · [停复牌](https://tushare.pro/document/2?doc_id=214)

截面请求失败时，`failureStage` 标明上游获取、输入校验或发布事务（`provider`、`validation`、`publication`）。`failureDetail` 保留 HTTP 状态、上游业务码、异常类型或 SQLState 等机器标识。单次全市场截面的读取超时为 75 秒，总请求上限 90 秒，任务租约为 180 秒。只有同一来源、日期及接口的原请求已达到 `failed / transient`，才可在 POST 中携带 `retryOf=<原请求号>` 进行恢复；重送同一恢复请求仅建立一个后继，原失败回执仍可按其编号查询。

### 按股票轮询

北京时间 16:05 起，调度器按交易日历为目标股票分别安排日线（`daily`）、复权因子（`adj_factor`）、停复牌（`suspend_d`）任务。日终任务的 `round='eod'`，起止日期均为该交易日。首次接入时，较早日期按段回补。服务重启后根据数据库中的排期游标续排，失败重试复用同一任务。

控制台「全市场监控驾驶舱 → 日终增量采集监控」按日期汇总三类任务。观察时应同时看已入库的股票数和有成功采集回执的股票数。停复牌查询成功返回零条时计为「无事件」。历史多日批次无法证明某只股票在指定日期的返回结果时，单列为待核实。

PostgreSQL 中 `md.feed_job` 保存任务当前状态、重试次数、下次执行时间和原因，`md.feed_attempt` 记录每次领取、结束、结果及采样的 Trace ID。`md.source_batch.feed_attempt_id` 把发布回执关联到实际的采集尝试。按日期查看日终任务及其尝试可执行：

```sql
SELECT j.scope AS symbol, j.api, j.state, j.reason, a.generation, a.started_at,
       a.finished_at, a.outcome, a.trace_id
FROM md.feed_job j
LEFT JOIN md.feed_attempt a USING (job_key)
WHERE j.round = 'eod' AND j.from_day = DATE '2026-12-02'
ORDER BY j.scope, j.api, a.generation;
```

## 行情服务的 OpenTelemetry 监控

从控制台侧栏打开[服务运行监控](http://127.0.0.1:8000/#view=service-metrics)，可查看行情 Java 进程的运行时长、CPU 利用率、JVM 堆、线程数和累计 GC 时间，Netty 收到的 HTTP 请求数、4xx/5xx、在途请求和平均耗时，以及发往 TuShare 的请求数、失败数和平均耗时。使用单独的 HTTP 接口 `/v1/market/service-metrics` 直接读取进程内 OpenTelemetry SDK 的累计指标；本机查看无需安装 Collector。计数在行情服务重启后重新累计，尚无请求时平均耗时为空。CPU 利用率取 JVM 最近一次有效测量。

要把相同指标和追踪发送至已有的遥测平台，将 Collector 的 OTLP 地址配置在**行情 Java 进程**的环境中后重启。以下示例假设 Collector 监听本机 4318，使用 HTTP/protobuf。没有配置导出目标时，本机仪表仍可使用。

```powershell
$env:OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:4318'
```

默认服务名为 `market-data-service`。Netty 服务端追踪按路由记录一次 HTTP 请求，采集尝试由 `market.feed.collect` 记录，包含 TuShare 客户端 `tushare.request` 调用。日终异常明细可用已采样的 Trace ID 关联具体尝试。`http.server.request.duration`、`market.tushare.request.duration` 和 `market.feed.duration` 的单位均为秒。采样、TLS 和导出凭据支持 [OpenTelemetry Java SDK 配置](https://opentelemetry.io/docs/languages/java/configuration/)。

## HTTP 接口

研究侧可用独立消费者保存分钟证据。在已配置的仓库 Python 环境执行下列命令，逐页将证据和游标一起提交至 SQLite。相同消费者重启后从已提交的位置续读；另设 `--consumer` 可独立读取同一发布流。HTTP 410 会记录缺口并退出，补查旧交易日后可用 `--resnapshot` 建立新基线。

```powershell
.\.venv\Scripts\python.exe -m market_research.minute_feed --db .research/minute-evidence.sqlite --symbol 601398.SH --day 2026-12-02 --consumer research --follow
```

分钟组的 `pollingPlan` 按当前装载的账户及接口配置估算，沿用调度器相同的选路和分批策略。按所选日期的本地上市登记及交易日历统计范围，按共享额度组封顶。旧交易日的实收证据可从 `minute-receipts` 按知识时点查询。[完整口径与工行验证](../docs/market-data-service-architecture.html#minute-receipts)

| 方法和路径 | 参数与行为 |
| --- | --- |
| GET `/health` | 检查进程与数据库连接 |
| GET `/v1/market/service-metrics` | 读取当前进程内的 OpenTelemetry 系统指标快照，无需查询数据库 |
| GET `/v1/market/daily-collection` | `tradeDate=YYYY-MM-DD`。读取采集器、交易所日历、三类日终任务的完成进度、库存和异常样本 |
| GET `/v1/market/collection-progress` | `tradeDate,dataset`，类型取 `daily,adj_factor,suspend_d,minute` 之一。可按完整股票代码或数字前缀 `symbol`、结果 `result=all/success/failed/unfinished` 筛选，`offset,limit` 分页（默认 20，上限 50，0 只取概览）。返回全组进度及当页逐股的执行结果、时间和最近五次尝试。 |
| GET `/v1/market/minute-receipts` | `tradeDate,knownAt` 指定交易日和含时区的知识时点。可传完整 A 股代码 `symbol`、收盘分钟 `minute=HH:mm`。全市场默认返回最近到期分钟，指定股票默认返回全天。各分钟列出实时、迟到、当日补采、历史与缺口。 |
| GET `/v1/market/daily-bars` | `symbols,from,to`。返回原价、成交股数、元、复权因子和覆盖情况。单股加 `projection=source-tables-v1&part=daily` 可取冻结源表字段，另支持 `trade_cal,adj_factor,suspend_d` |
| GET `/v1/market/daily-bars?projection=observed-bars-v1` | 单股按 `dataVersion` 读取实际发布的未复权 OHLC、成交股数和手数、人民币成交额。每行带来源、修订号和首次可见时刻。缺少交易所日历时也能读取已发布的报价；停牌和缺数日不会生成价格行。交易日覆盖率另由默认日线视图核对。 |
| GET `/v1/market/intraday-minutes` | `tradeDate,symbols,mode=snapshot`。读取全部快照页后，用末页 `resumeCursor` 作 `mode=changes` 的 `cursor`，按发布顺序读取新增、更正和撤回 |
| POST / GET `/v1/market/intraday-minutes/recovery` | POST 传查询参数 `symbol,from,to`，请求最多 31 个已收盘的自然日。GET 传 `symbol,tradeDate`，读取补数状态、来源、摘要及可用记录 |
| GET `/v1/market/indices` | 指数目录。可按 `symbols` 或 `kind=broad`、`kind=sw_l1` 筛选 |
| GET `/v1/market/cockpit-market` | 传入 `tradeDate` 和带时区的 `knownAt`。同一只读事务内返回当时可见的个股广度、沪深北量额分时和六个固定指数。发布水位、交易日和知识时点随响应返回。 |
| GET `/v1/market/index-daily-bars` | `from,to`，可选 `symbols,kind`。返回指数行情和供应商量额单位 |
| GET `/v1/market/industry-memberships` | `asOf`，可选 `symbols,indexCode,from`。默认返回当日生效记录；提供 `from` 时返回与闭区间相交的成员记录。剔除日按排他上界处理，`sourceIsNew` 为来源的最新标志。 |
| POST / GET `/v1/market/dragon-disclosures` | `dataset=top_list`（日榜）或 `top_inst`（席位），`symbol` 和 `tradeDate`。POST 按单股票、单交易日入队，同一小时复用请求。GET 可带返回的 `requestId` 读取原回执，包含来源、实际取得时刻、行和内容摘要。 |
| POST / GET `/v1/market/company-announcements` | `symbol,from,to`，单只 A 股，起止公告日均包含，最多 31 个自然日。POST 提交采集，同一来源、股票及区间在同一 UTC 小时复用任务。GET 可带返回的 `requestId` 读取原回执。 |

公告采集需要在具有全量公告权限的账号 `apis` 中配置 `anns_d`。例如，POST 查询参数 `symbol=601398.SH&from=2026-11-06&to=2026-12-06` 可提交工商银行的公告索引。完整回执带有取得时刻 `availableAt`、内容摘要 `dataVersion` 和行数组 `rows`。行中保留公告日、股票代码、简称、标题、原始文档 URL，以及来源提供的发布时间 `rec_time`。发布时间缺失时为 null。成功空回执的行数组为空。上游返回后续页标记或达到单次 2,000 条上限时，任务以截断失败结束。采集器仅请求公告索引。[TuShare 上市公司全量公告](https://tushare.pro/document/2?doc_id=176)

日期使用 `YYYY-MM-DD`，多证券用逗号分隔。分页使用 `pageSize`（1–1000）及响应中的 `nextCursor`。跨品种或四表对账时，后续请求带上首个响应的 `dataVersion`。过期分钟返回 HTTP 410，回应中带有交易日与补数入口。请求繁忙或数据库暂不可用时返回 HTTP 503 和 `Retry-After`。

龙虎榜两个接口按采集账号分别授权。实际启用时，在已有账号的 `apis` 中加入相应接口。服务采用上海时间 18 时作为当日请求的最早受理时间。完整数据包按证券编码分散到 128 个分片，回执表保存任务、采集尝试、取得时刻和数据包索引。接口拒绝读取与成功返回零行有独立状态。金额字段以人民币元计。[龙虎榜每日明细](https://tushare.pro/document/2?doc_id=106) · [龙虎榜机构明细](https://tushare.pro/document/2?doc_id=107)

个股板块轮动消费 `index_classify`、`sw_daily`、`index_daily`、`index_member_all` 和上交所 `trade_cal`。行情账号须按接口授权，基准列表需包含沪深 300。查询行业日线时，`reportedPctChange` 使用上游百分比原值。V13 迁移前的旧行缺少该字段时返回 null。

## 从备份恢复

使用 PostgreSQL 备份恢复到目标库，核对发布水位及行情行数后，在恢复库开放访问前执行一次 `java -jar market-data-service/target/market-data-service-0.1.0.jar rotate-epoch`。该命令连接当前环境指定的行情库，生成新的 epoch，保留恢复点的发布号。随后按常规方式启动服务。恢复前签发的版本和游标将返回 HTTP 410，消费者可按响应指引重新同步。

## 自动化验证

驾驶舱使用上证指数、深证成指、创业板指、沪深300、科创50、北证50。保留已有中证500采集配置。账户按授权添加 `index_daily`、`stk_limit`、`rt_idx_min`、`rt_idx_min_daily` 或 `idx_mins`。两个指数实时接口分别读取最近闭合分钟和当日累计分钟。指数分钟使用独立序列，涨跌停按对应股票当日已发布的限制价判断。启用指数分钟前需在 `market.feed.minute-labels` 中设置已核实的接口时间标签。[实时指数分钟](https://tushare.pro/document/2?doc_id=420) [历史指数分钟](https://tushare.pro/document/2?doc_id=419) [每日涨跌停价格](https://tushare.pro/document/2?doc_id=183)

盘中分市场曲线累计已发布个股分钟成交，量以手、额以人民币元计。同比较取前一交易日相同交易分钟。缺少配对分钟或量额字段时对应值为空。每个市场使用各自日历，休市、日历未知和行情未发布可分别辨认。日线以交易所收盘为最早可见界限，同时受实际发布水位约束。没有完整证券目录时，仅展示有行情的股票和已知目录，不推算市场总量。

`mvn.cmd -f market-data-service/pom.xml test` 默认执行不依赖数据库的用例。执行完整集成测试时，分别准备三个独立 PostgreSQL 17 临时库，按下表设置环境后执行同一命令。数据库用户应有迁移权限，密码通过本机测试环境注入。采集测试使用回环 HTTP 模拟 TuShare。

| 测试 | 环境和数据 |
| --- | --- |
| 写入、分表、归档与 epoch | `MARKET_STORE_TEST_URL`、`MARKET_STORE_TEST_USER`、`MARKET_STORE_TEST_PASSWORD`。库名为 `market_store_test` 或以 `market_store_test_` 加 32 位小写十六进制后缀 |
| 查询、更正、分页与分钟轮换 | `MARKET_QUERY_TEST_URL`、`MARKET_QUERY_TEST_USER`、`MARKET_QUERY_TEST_PASSWORD`。每次使用新的空库 |
| 双账号和任务恢复 | `MARKET_FEED_TEST_URL`、`MARKET_FEED_TEST_USER`、`MARKET_FEED_TEST_PASSWORD`。将 `MARKET_FEED_TEST_SNAPSHOT` 指向工行原始 `snapshot.json` 的绝对路径，可一并核对两个模拟账号分批采集后的完整内容摘要 |

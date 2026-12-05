# A 股共享行情服务架构设计 V1

**架构设计 V1 · 2026-12-05 · 基线 `develop@6952a8b`。** 面向行情服务开发、研究端接入及数据库运维。首版 Spring Boot 模块已可运行。本文记录存储、接口与验收目标，启动命令和有效配置见服务手册。[平台主规划](market-research-engine.md) · [启动与多账号采集](../market-data-service/README.md)

## 1. 先决定数据放在哪里

**建议首版仅引入 PostgreSQL 作为行情在线存储。** Windows 上直接运行一个 Spring Boot 进程，复用已有 PostgreSQL 实例，单建 `marketdata` 数据库、`md` schema 和应用角色。按股票编码做一致性哈希，日线、复权因子、停复牌和分钟行情四类事实各固定分为 128 张物理子表。同一只股票在各类事实中使用同一个桶号。全库共享发布水位，行情与研究之间只走 HTTP。

| 数据 | 权威副本 | 保留和读取方式 |
| --- | --- | --- |
| 正式日线、复权因子、历史证券目录、日历、停复牌 | 行情库中的版本表及其来源批次 | 长期保存已归档日和修订。近三年是全市场首次回填范围，上市以来的工行数据另行导入 |
| 已闭合的 1 分钟行情及当日更正 | 按证券分成 128 张的分钟版本表、全市场共用的分钟发布索引 | 供当日快照、批量订阅和补漏。日终归档后按交易日清理各桶的过期记录；跨日复算按证券和日期重新取数 |
| 供应商输入 | 行情库中的采集清单和压缩有效载荷 | 日频及参考数据随版本长期保留，常规分钟载荷随对应交易日轮换。备份另按恢复保留期管理 |
| 信号触发时的分钟、策略状态、研究快照、回放、报告 | 研究应用现有持久化及不可变实验文件 | 研究侧在消费时冻结原值和版本。即使行情侧已轮换分钟，已有信号仍能追溯至当时的证据 |

当前控制台的远程 Compose 使用 PostgreSQL 17，Windows 开发机已有到研究数据库的连接路径。建议以 PostgreSQL 17 的原生特性为兼容基线，上线前核实实际实例版本、空间、备份和建库权限。共实例仍共享磁盘、WAL 和故障域，须单独计量资源。[现有部署说明](console-deployment.md)

## 2. 运行架构与职责

![共享行情服务的采集、发布、存储和研究消费路径](figures/market-data-service-architecture.svg)

[打开可编辑架构图](figures/market-data-service-architecture.drawio)

| Spring Boot 内部模块 | 输入与输出 | 失败由谁处理 |
| --- | --- | --- |
| 交易日调度与补采 | 按交易所日历和当日在市名单，生成日线、分钟和缺口任务。请求合并后由同一采集器取数 | 任务租约到期可重领；历史回填用独立并发限额，为盘中采集留出配额 |
| TuShare 适配与校验 | 按接口授权和剩余配额选择账号，用各自的 token 并行读取不同分片。解析字段、单位、时间标签，保留来源 | 行数截断时拆分请求，频控时按受限范围冷却，权限或口径异常登记到对应接口 |
| 行情发布与日终归档 | 将事实、修订、覆盖状态和发布水位在一个本地数据库事务内提交 | 事务回滚后保留原发布版本。重复任务可重跑；盘后正式日线迟到进入补采队列 |
| 查询与版本导出 | 向 Python、TypeScript 返回固定版本的日线包和按发布顺序排列的分钟变更 | 返回部分覆盖、可重试错误或游标过期。普通读取只访问已发布数据 |

**Java 行情服务由 Spring Boot 启动。** 主类标注 `@SpringBootApplication`，以 `SpringApplication.run(...)` 创建应用上下文。采集调度器、行情发布服务、查询处理函数和网络生命周期组件均由 Spring 管理。JDBC 批量写入和数据库迁移脚本随应用交付，查询与采集分别限制并发。Windows 首轮仅监听回环地址，前端沿用 FastAPI。远程部署接入 Compose 内部网络，以服务身份鉴权。指标、缠论笔段和机会筛选继续在研究应用计算。[现有 Python 数据入口](../market_research/tushare.py) · [现有 TypeScript 行情入口](../src/data/ashares/tushare.ts) · [现有实验读取入口](../server/market_experiments.py)

### 2.1 直接使用 Reactor Netty HttpServer 提供行情 API

**服务端直接使用 `reactor.netty.http.server.HttpServer` 监听端口并注册路由。** 出站采集直接使用 `reactor.netty.http.client.HttpClient`。两个类均由 `io.projectreactor.netty:reactor-netty-http` 提供，Spring Boot 负责配置、依赖注入、调度和 JDBC 事务。[Reactor Netty 服务端](https://projectreactor.io/docs/netty/release/reference/http-server.html) · [Reactor Netty 客户端](https://projectreactor.io/docs/netty/release/reference/http-client.html)

每个请求方法和路径由一个独立的路由策略处理。Spring 收集策略后，`MarketHttpServer` 使用 `registerRoutes` 注册。公共处理流程负责鉴权、请求解码、线程调度和响应编码。日线策略 `DailyBarsRoute` 将参数绑定为 `DailyBarsQuery`，再交给 `MarketQueries`。分钟补采的 GET 和 POST 分别注册，支持在同一路径查询状态和提交申请。

```java
server = HttpServer.create().runOn(loops).host(host)
    .port(config.getRequiredProperty(MarketHttpProperties.PORT, Integer.class))
    .route(this::registerRoutes)
    .bindNow(Duration.ofSeconds(15));
```

监听地址和端口从行情服务配置读取，本机联调默认绑定 `127.0.0.1`。Spring Boot 使用 `spring.main.web-application-type=none` 创建应用上下文，并设置 `spring.main.keep-alive=true`。一个由 Spring 管理的 `SmartLifecycle` 组件在启动线程执行上述绑定、保存 `DisposableServer`，端口绑定成功后才标记就绪。停机时先停止接收新任务与查询，在规定时间内完成在途请求和发布事务，再释放连接池、工作线程及自建的网络资源。[Spring Boot 进程配置](https://docs.spring.io/spring-boot/appendix/application-properties/index.html#application-properties.core.spring.main.keep-alive)

| 路径 | 网络层负责什么 | 如何与行情库存取衔接 |
| --- | --- | --- |
| 研究端读取日线或分钟 | `HttpServer` 按方法和路径分发，处理函数负责参数校验、HTTP 状态和 JSON 响应 | 将一页的 JDBC 查询交给有界读取线程池，读完即归还连接，再异步发送响应。慢客户端不会在发送期间占用数据库连接 |
| 调度器向 TuShare 取数 | `HttpClient` 从连接池取得连接，发送该账号的 JSON POST。分别限制连接池等待、连接、相邻两次读取的间隔和整次请求耗时，聚合响应前按数据块累计字节并限制每批大小 | 小批分片拉取，大批解析、校验和摘要计算交给工作线程。收到完整且有效的批次后，发布线程才开启写事务 |

Netty 事件循环负责网络读写。所有 JDBC 调用，包括取得连接、执行 SQL、提交或回滚，都在有界工作线程上完成。例如，读取一页可用 `Mono.fromCallable(...).subscribeOn(jdbcReadScheduler)` 封装同步查询，写入则在发布工作线程内用 `TransactionTemplate` 执行整个批次。事实行、修订、覆盖状态和发布水位在同一事务提交，第 5 节给出顺序。线程数和等待队列均设上限，读取、盘中发布和历史回填分别分配并发额度，总数据库并发受 JDBC 连接池预算约束。[Reactor 对阻塞调用的调度建议](https://projectreactor.io/docs/core/release/reference/faq.html)

读取队列满时，API 返回 `503` 和 `Retry-After`。写入积压时，调度器暂停领取新的回填任务，为盘中发布保留额度，已领取但失败的任务沿用租约重试。查看行情的客户端断开时，只结束该请求，共享采集任务由调度器继续推进。

### 2.2 TuShare 多账号 token 并行采集

首版支持一个 Java 进程同时使用多个 TuShare 账号。以工行历史日线为例，调度器可把互不重叠的年份分给账号 A、B 同时读取。两名研究用户查看工行同一个已闭合分钟时，调度器仍只生成一份采集任务。

**账号配置。** 每个账号配置稳定的内部别名、供应商地址、允许的接口、配额归属和密钥引用，例如 `icbc-a → TUSHARE_TOKEN_A`、`icbc-b → TUSHARE_TOKEN_B`。单账号部署也可引用现有的 `TUSHARE_TOKEN`。适配器仅在本次 POST 的请求体内填入该账号的 token，关闭请求体日志和自动重定向。构建客户端时设置 `.disableRetry(true)`，关闭连接重置后的隐式重发，所有重试都由调度器逐次登记并预占配额。轮换密钥沿用账号别名和配额余额。接口权限、独立额度及多账号共同使用范围按实际授权登记，日线、历史分钟和实时分钟分别配置。[客户端重试设置](https://projectreactor.io/docs/netty/release/api/reactor/netty/http/client/HttpClient.html#disableRetry(boolean)) · [TuShare HTTP 请求格式](https://tushare.pro/document/1?doc_id=40) · [接口权限与频次](https://tushare.pro/document/1?doc_id=290) · [账号使用约定](https://tushare.pro/document/1?doc_id=409)

| 调度时刻 | 行为 |
| --- | --- |
| 选择账号 | 先合并相同任务，再按接口能力、数据口径、可用额度和空闲并发槽筛选账号。可用账号按剩余额度分担互不重叠的证券或日期分片，为盘中采集预留容量。只有一个合格账号时，所有分片排队交给它 |
| 发出请求 | 取得账号的在途并发槽后，在一个短事务内领取任务租约、登记本次尝试并预占适用的账号、接口及共享配额，提交后发送。额度用尽则释放并发槽，记下最早可重试时间。请求完成、失败或超时均归还并发槽 |
| 处理失败 | 同时检查 HTTP 状态与 TuShare 响应体中的业务状态。限频使对应配额范围冷却，共享额度耗尽时，同组账号一起等待。token 无效则暂停该凭据，单接口无权限则停用该账号的该接口。网络超时计入尝试，调度器按退避时间和重试上限重新分配；没有授权账号时登记覆盖缺口 |
| 合并结果 | 可由同来源、同口径且有授权的另一账号接手失败分片。每次尝试单独记账，入库按原任务键、租约代数和行情业务键发布。旧租约的迟到响应只作审计，切换账号不会新增一根 K 线 |

首版在 PostgreSQL 保存配额范围、窗口用量和冷却截止时间。调度器恢复后沿用未到期的窗口；发出后未收到响应的尝试保留用量，所有自动重试都经过同一调度入口。实际 token 由环境变量或密钥存储提供。行情库、HTTP 查询响应、日志和研究快照只使用各自所需的非敏感字段。

### 2.3 Spring Boot Starter 与依赖管理

基础设施优先采用与 Spring Boot 配套的官方 starter。构建时由 Spring Boot 的依赖清单（`spring-boot-dependencies` BOM）统一管理 starter、PostgreSQL 驱动和 Reactor Netty 的兼容版本。HTTP 处理函数由应用显式注册，数据源与中间件客户端则由 Spring Boot 按所选依赖和配置创建。[Spring Boot 依赖管理与 Starter](https://docs.spring.io/spring-boot/reference/using/build-systems.html)

| 用途 | 依赖 | 在行情服务中的作用 |
| --- | --- | --- |
| 首版应用容器 | `org.springframework.boot:spring-boot-starter`（JDBC starter 已传递引入） | Spring Boot 管理应用配置、Bean 和启动、停机生命周期 |
| 首版 PostgreSQL 读写 | `org.springframework.boot:spring-boot-starter-jdbc`，另加运行时驱动 `org.postgresql:postgresql` | 用 `spring.datasource.*` 配置数据源与 HikariCP 连接池；查询和发布服务注入 `JdbcTemplate`，在 JDBC 工作线程上以本地事务完成分表写入和水位更新 |
| 首版 HTTP 网络层 | `io.projectreactor.netty:reactor-netty-http` | 入站 `HttpServer` 注册日线与分钟路由，出站 `HttpClient` 发起 TuShare 采集请求 |
| 首版 JSON 编解码 | `org.springframework.boot:spring-boot-starter-json` | 路由处理函数与 TuShare 适配器共用由 Spring 管理的 JSON 编解码组件，保持日期、字段名和十进制价格的表示一致 |
| 启用 Redis 缓存时 | `org.springframework.boot:spring-boot-starter-data-redis` | 通过 `spring.data.redis.*` 配置连接，使用默认的 Lettuce 客户端。以证券和发布版本标识热点报价，缓存未命中或不可用时从 PostgreSQL 回读 |

首版验收用 PostgreSQL 启动完整的行情读写流程。达到第 3 节的热点查询条件后，再将 Redis starter 和 Redis 服务一起接入，并验证缓存失效时同一行情版本仍能从数据库重读。[Spring Boot SQL 数据源](https://docs.spring.io/spring-boot/reference/data/sql.html) · [Spring Boot Redis 集成](https://docs.spring.io/spring-boot/reference/data/nosql.html#data.nosql.redis)

## 3. 存储中间件及升级条件

| 候选 | V1 决策 | 何时值得调整 |
| --- | --- | --- |
| PostgreSQL 原生表、B-tree、声明式分区 | 主写库。股票事实按桶号做 LIST 分区，跨股分钟发布索引按交易日做 RANGE 分区。唯一约束、行锁和事务覆盖去重、版本发布、任务租约与归档 | 全市场试运行测出研究库受到 I/O 或备份干扰时，优先将 `marketdata` 移到独立 PostgreSQL 实例。API 和数据模型保持兼容 |
| Redis | 可选的热点读缓存，行情事实和发布水位由 PostgreSQL 持久化 | 若索引调优后重复热点读仍超过延迟预算，按第 2.3 节引入 Redis starter，缓存按发布版本标识的最近报价或目录，淘汰后从 PostgreSQL 重建。[Redis 持久化](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/) |
| TimescaleDB / ClickHouse | 首版在同一 PostgreSQL 库保存按日过期的分钟和长期日线 | 若需求变为长期保留全市场分钟，再用真实保留期比较 TimescaleDB 的时序表、压缩与查询成本。若主要瓶颈是跨多年截面扫描，可将 PostgreSQL 已发布版本异步导入 ClickHouse 作分析副本，并核对更正的可见性。[Timescale 时序表](https://docs.timescale.com/use-timescale/latest/hypertables/) · [ClickHouse 替换与合并语义](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree) |
| 对象存储、消息队列 | 首版把小批压缩载荷和发布记录一同存入 PostgreSQL；消费者通过 HTTP 拉取 | 原文超过备份窗口时，可把压缩内容按摘要迁到对象存储，先校验对象再提交引用。独立消费者数或订阅延迟超过实测预算时，才把已提交变更转发到消息系统，保留发布位置与重放能力 |
| SQLite | 继续作为冻结的单次研究实验库，与行情服务并存 | 已发布的工行 A–E 实验可以直接读取；新实验固定行情输入后仍可导出相同格式。[工行实验契约](icbc-experiment.md) |

## 4. 行情的数据模型

### 4.1 标识、时间和单位

- **证券。** 内部使用稳定的 `instrument_id BIGINT`，对外使用带市场后缀的 `symbol`。供应商代码、交易所、名称、上市状态、所属行业都有生效区间。历史回填用目标交易日的目录，纳入后来退市的证券。股票、宽基和申万一级指数分别标记资产类别、单位和可用数据集。
- **交易时间。** `trade_date DATE` 为交易所当地日期，`minute_end_at TIMESTAMPTZ` 为已闭合分钟的结束时刻。存储时刻带时区，API 返回带偏移的 ISO 8601；按 `Asia/Shanghai` 划分沪深北的交易日。保留原始时间标签、接口名、时段和映射版本。按交易所、产品及日期校验开闭市、午休和集合竞价。用样本核对供应商的 09:30 标签含义，再映射到分钟键；缺少约定时先隔离该批。
- **何时可知。** 记录交易发生时点、供应商明示的 `source_published_at`（可空）、收到响应的 `received_at`、完成校验的 `validated_at` 和提交位置 `release_id`。HTTP 的 `availableAt` 取该发布已提交后服务首次核实其可读的持久时间戳。发布线程提交后另开短事务，在 `publication` 中一次性登记 `visibility_observed_at`；若提交后崩溃，由恢复线程或首次读取该批的请求补记再返回。这个时间可保守晚于提交。研究端另存第一次实际消费时间和水位，回放信号时以**当时已消费的位置**为界。早年数据在今天回填，采集时间写今天。
- **数值。** 原价与因子分别保存，数据库采用精确 `NUMERIC`，Java 解析为 `BigDecimal`，HTTP 小数按十进制字符串传输。首版以元、股和元作为股票的价格、标准成交量、标准成交额单位。日线另保留来源的手、千元和盘后专用字段；原字面值可从来源载荷取回。价格、因子为正，量额非负，`low ≤ min(open,close) ≤ max(open,close) ≤ high`。未知量额用 NULL 和缺失原因，指数按自身单位字典映射，指数点位不乘股票因子。

| 来源接口 | 输入语义 | 入库动作 |
| --- | --- | --- |
| `daily` | 未复权日 OHLC，常规成交量为手、金额为千元；盘后量额另列 | 保留原价与分项，以经验证的该产品单位系数归一化。当前股票日线适配按 100 股/手、1,000 元/千元转换。[TuShare 日线字段](https://tushare.pro/document/2?doc_id=27) |
| `rt_min` / `rt_min_daily` | 前者提供闭合周期行情，后者可按单只证券补当日累计的分钟明细；量为股、额为元 | 两路按同一标准分钟键对账。对账先统一时段和单位；缺时段、停牌、未取齐时跳过加总比较。[实时分钟](https://tushare.pro/document/2?doc_id=374) · [当日补数](https://tushare.pro/document/2?doc_id=457) |
| `stk_mins` | 指定证券及范围的历史分钟，官方文档列出自 2010 年起，授权与实时分钟分开 | 用于跨日恢复和预热。输出标记历史补取时间及版本。早于覆盖起点或无权限时记录缺口。[历史分钟](https://tushare.pro/document/2?doc_id=370) |
| `adj_factor`、`trade_cal`、`suspend_d` | 因子、自然日日历、停复牌事件为独立事实 | 每股当日因子可在无报价日存在；日历含闭市日；保留一天内多条 S/R 及时间段原值。固定后复权 OHLC 由消费者按当日原价乘当日因子生成。[仓库数据口径](market-research-data.md) |

### 4.2 表、主键与保留期

以下表名均位于 `md`。版本表采用追加写。表中的**业务键**确定一个事实，业务键加 `release_id` 唯一确定该事实的一次发布。读取水位 W 的当前值时，取该键最后一个 `release_id ≤ W` 的版本，再应用撤回标记。自然键以服务选定的标准产品为单位，原始供应商与其请求批次保存在来源列。若将来并行提供两种独立报价口径，给两种口径分别分配 `series_id` 并纳入行情键。

| 实体表 | 业务键 / 主键 | 关键字段、查询与保留 |
| --- | --- | --- |
| `feed_contract` | `(provider,endpoint,mapping_version)` | 冻结源字段、资产适用范围、价格基准、量额换算、时段标签及标准化规则。每个采集批次引用一个不可变映射版本。长期 |
| `instrument`、`instrument_listing_rev` | 稳定证券 ID；`(instrument_id,effective_from)` 的版本 | 交易所、品种、显示代码/名称、状态、上市/退市日、`effective_to`；按代码及生效日查历史身份，校验同市场同代码的生效区间无歧义。长期 |
| `instrument_route` | `instrument_id`；同时唯一约束 `(instrument_id,shard_id)` | 保存该证券首次登记的规范代码、固定桶号，供四类股票事实共同引用。与证券主表同生命周期 |
| `calendar_rev`、`session_template_rev` | `(exchange,calendar_date)`；`(exchange,product,effective_from,session_no)` | 是否开市、前一交易日、时段与分钟标签规则；自然日连续，日历未知时标待补。原始停市、半日及临时变更另发版本。长期 |
| `suspension_rev` | `(instrument_id,trade_date,event_type,source_slot)` | 从明确时段或供应商事件 ID 生成稳定槽位；同日允许停牌、复牌同时存在。按日完整响应校正时，撤回已消失的旧事件；不完整响应禁止推断删除。长期 |
| `daily_bar_rev` | `(instrument_id,trade_date)` | 未复权 OHLC、原量及原单位、标准量额、盘后量额、来源批次、发布号、撤回标记。最新视图每股每天最多一根。长期 |
| `factor_rev` | `(instrument_id,trade_date)` | 当日乘数、因子口径、来源批次和发布号；独立于日线的到达/更正时间。长期 |
| `industry_member_rev` | `(classification_version,instrument_id,effective_from)` | 行业指数 ID、截至日、生效依据和发布时间。宽基/行业指数日线复用日线实体；目录、行业历史变化供截面回填。第二批接入 |
| `minute_rev` | `(trade_date,instrument_id,minute_end_at)` | 每次变更一行，含 OHLC、标准量额、时段、来源及发布号。按股票编码分 128 张，桶内按交易日轮换 |
| `minute_change` | `(trade_date,release_id,item_no)` | 全市场分钟发布索引。每项指向某个桶里一条准确的行情版本或撤回记录。按交易日保留与回收 |
| `coverage_rev` | `(dataset,scope_id,trade_date)` | 日频按证券，日历按交易所；预期、实收、状态、缺失原因、规则和相关批次。分钟缺口用同范围的缺失分钟区间列表；仅有汇总时注明采样范围。日覆盖长期，分钟逐项明细与同日分钟一同清理，日汇总长期 |
| `ingest_job`、`source_batch` | 任务按数据集、范围、目标轮次唯一；每次上游尝试用 `batch_id` | 任务保存状态、租约代数和最早重试时间。尝试记录账号别名、各适用配额范围及预占时间、尝试号、请求范围/字段、发出及接收时间、映射版本、供应商状态、件数、摘要、载荷定位。账号别名仅用于内部审计，行情键和研究快照摘要沿用数据源及原有字段。日频清单长期，分钟批次轮换后留日汇总 |
| `quota_window` | `(quota_scope,policy_id,window_start)` | 按实际策略登记账号、接口或多个账号共用的额度，保存预占用量和冷却截止时间。适用的额度在同一事务一并预占或一并放弃。滚动窗口按尝试时间累加最近窗口内用量；相关尝试与冷却至少保留至窗口结束及冷却到期 |
| `raw_daily_payload`、`raw_minute_payload` | 内容摘要；分钟为 `(trade_date,digest)` | 保存允许字段的原始响应数据段和字段顺序，压缩为 `BYTEA`。分别生成压缩前字节 SHA-256 与规范化事实摘要，避免把 JSON 排版变化视为价格更正。只接受成功、有效的行情数据段，剔除请求凭据。生命周期随所支撑版本 |
| `publish_head`、`publication`、`archive_day_rev` | 单行水位；发布号；`(exchange,trade_date)` 的版本 | 库代际 `epoch`、最后提交发布号、可读确认时间、批次来源、各类变更数。归档状态与待补清单按 `(exchange,trade_date,release_id)` 追加，查询 W 时返回当时的归档边界。发布登记保留日频历史所需信息；分钟载荷和行明细可过期 |

**确定整表回补的边界。** 证券、行业身份与日历的改动也发版本；历史名单变更会重算覆盖分母。删除或撤回用墓碑版本表示。修正证券身份的生效起点时，用同一发布号撤回旧区间、写新起点，避免两条身份同时有效。停牌与成交矛盾可和“有报价”并存，质量告警单列。分钟缺一个桶不自动补零，供应商实际给出的零成交分钟可保留。

以一根工行日线为例，`daily_bar_rev.instrument_id` 指向证券主表，`release_id` 指向发布清单，`batch_id` 指向采集清单。后者以映射版本解释“手”和“千元”，以载荷摘要及源行键定位供应商原值。同日的 `factor_rev` 可引用另一个采集批次和更晚的发布号。数据库对同生命周期的父子表建立外键；分钟轮换时先处置短期子记录再回收短期原文，长期研究证据持有独立副本。供应商数字的字面格式变化也记入采集审计；仅有格式变化时，已发布行情继续引用先前的源行。

### 4.3 股票编码一致性哈希与 128 张分表

**每类股票事实各有 128 张子表。** 在一个 PostgreSQL 数据库内，日线、因子、停复牌和分钟各有一个逻辑父表，父表只做路由，共 512 张存放事实的子表。分钟也固定为 128 张，新增交易日复用这些子表。交易日历、证券目录、跨证券采集批次、混合范围的覆盖记录、发布索引与水位由全市场共用。TuShare 任务怎样分给账号与证券写入哪张表相互独立。

**路由约定（版本 1）。** 从证券目录取得首次登记的完整代码，去掉首尾空格、保留数字前导零，将交易所后缀转为 ASCII 大写，例如 `601398.SH`、`000001.SZ`。无后缀的输入先经目录消歧。采用 Rendezvous 一致性哈希（HRW），候选桶号固定为 `000` 到 `127`。对每个桶计算“完整代码 + ASCII 竖线 + 三位桶号”的 UTF-8 字节串的 SHA-256，将摘要从首字节起按无符号大小比较，选得分最高的桶，相同取编号较小的桶。工行 `601398.SH` 命中 **069**，`000001.SZ` 命中 **065**，`000001.SH` 命中 **081**。[HRW 算法原文](https://www.cs.ucr.edu/~ravi/Papers/Jrnl/HRW98.pdf)

**只在登记证券时计算路由。** PostgreSQL 保存初始代码和桶号，接入层可缓存 `instrument_id → shard_id`。报价、更正、撤回、历史补录和按代码查询都先解析证券身份。证券换码时登记新别名及生效日，历史和新行情仍走原桶。重新使用旧代码的新证券有独立的证券 ID。事实表通过 `(instrument_id,shard_id)` 外键阻止写错桶；发布使用父表和绑定参数，调用方无需拼接表名。[PostgreSQL 17 分区与唯一约束](https://www.postgresql.org/docs/17/ddl-partitioning.html)

新行情库可在一个事务内创建路由表、四个父表、全部 512 张事实子表和分钟发布索引。下面摘录路由和分钟表的关键约束，路由函数接收已经规范化的证券代码，使用 PostgreSQL 内置 SHA-256。[下载四类行情的分表建表 SQL](sql/market-data-shards-v1.sql) · [PostgreSQL 二进制字符串函数](https://www.postgresql.org/docs/17/functions-binarystring.html)

```sql
CREATE SCHEMA IF NOT EXISTS md;

CREATE FUNCTION md.symbol_shard_v1(route_symbol text) RETURNS smallint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT bucket::smallint
  FROM generate_series(0, 127) AS b(bucket)
  ORDER BY sha256(convert_to(
    route_symbol || '|' || lpad(bucket::text, 3, '0'), 'UTF8'
  )) DESC, bucket
  LIMIT 1
$$;

CREATE TABLE md.instrument_route (
    instrument_id bigint PRIMARY KEY,
    route_symbol  text NOT NULL CHECK (route_symbol COLLATE "C" ~ '^[0-9]{6}[.][A-Z]+$'),
    shard_id      smallint NOT NULL CHECK (shard_id = md.symbol_shard_v1(route_symbol)),
    UNIQUE (instrument_id, shard_id)
);
```

日线父表使用 `PARTITION BY LIST (shard_id)`，主键为 `(shard_id,instrument_id,trade_date,release_id)`。因子沿用此主键，停复牌将事件类型和槽位纳入主键。分钟表同样按桶分区，每个桶内建交易日索引以支持到期清理。下面展开分钟正式报价与撤回约束，完整迁移还需按第 4.2 节关联证券主表、来源和单位映射。

```sql
CREATE TABLE md.minute_rev (
    shard_id       smallint    NOT NULL,
    trade_date     date        NOT NULL,
    instrument_id  bigint      NOT NULL,
    minute_end_at  timestamptz NOT NULL,
    release_id     bigint      NOT NULL,
    batch_id       bigint      NOT NULL,
    received_at    timestamptz NOT NULL,
    validated_at   timestamptz NOT NULL,
    is_retracted   boolean     NOT NULL DEFAULT false,
    open_px numeric, high_px numeric, low_px numeric, close_px numeric,
    volume_shares numeric CHECK (volume_shares >= 0),
    amount_cny    numeric CHECK (amount_cny >= 0),
    PRIMARY KEY (shard_id, instrument_id, trade_date, minute_end_at, release_id),
    FOREIGN KEY (instrument_id, shard_id)
      REFERENCES md.instrument_route (instrument_id, shard_id),
    CHECK (is_retracted OR
      (open_px IS NOT NULL AND high_px IS NOT NULL AND low_px IS NOT NULL
       AND close_px IS NOT NULL AND low_px > 0 AND low_px <= open_px
       AND low_px <= close_px AND high_px >= open_px AND high_px >= close_px))
) PARTITION BY LIST (shard_id);

DO $$
DECLARE
    bucket integer;
BEGIN
    FOR bucket IN 0..127 LOOP
        EXECUTE format(
            'CREATE TABLE md.%I PARTITION OF md.minute_rev FOR VALUES IN (%s)',
            'minute_rev_' || lpad(bucket::text, 3, '0'), bucket
        );
    END LOOP;
END $$;

CREATE INDEX minute_rev_trade_day ON md.minute_rev (trade_date);
```

建库迁移为另外三个父表各执行相同的分表循环。插入 `md.daily_bar_rev` 的工行日线实际写入 `md.daily_bar_rev_069`，对应分钟写入 `md.minute_rev_069`。部署检查每个父表的叶表编号是否完整覆盖 000–127，缺少任一叶表即停止启用这个写入版本。

### 4.4 单股查询、跨表分页与发布位置

全市场分钟订阅共用一张轻量逻辑索引 `minute_change`，按交易日建立分区。索引在全市场范围约束每个发布位置唯一，每项通过外键指向准确的分钟修订。该索引、分桶事实及发布水位在同一事务提交。每个交易日开盘前只需预建一个索引分区，下例展示单日边界。

```sql
CREATE TABLE md.minute_change (
    trade_date    date NOT NULL,
    release_id    bigint NOT NULL,
    item_no       integer NOT NULL CHECK (item_no > 0),
    shard_id      smallint NOT NULL,
    instrument_id bigint NOT NULL,
    minute_end_at timestamptz NOT NULL,
    PRIMARY KEY (trade_date, release_id, item_no),
    UNIQUE (trade_date, shard_id, instrument_id, minute_end_at, release_id),
    FOREIGN KEY (shard_id, instrument_id, trade_date, minute_end_at, release_id)
      REFERENCES md.minute_rev
) PARTITION BY RANGE (trade_date);

CREATE TABLE md.minute_change_20261202 PARTITION OF md.minute_change
  FOR VALUES FROM ('2026-12-02') TO ('2026-12-03');
CREATE INDEX minute_change_by_stock ON md.minute_change
  (trade_date, instrument_id, release_id, item_no);
```

按发布顺序读取时，先取一页指针，再按桶和完整主键取回对应版本并恢复全局顺序。限定股票时在内层分页前加入证券过滤。跨桶不会重置 `item_no`；单股和全市场读取使用同一种游标。以下冒号参数表示绑定值。

```sql
WITH page AS MATERIALIZED (
  SELECT * FROM md.minute_change
  WHERE trade_date = :day
    AND (release_id, item_no) > (:after_release, :after_item)
    AND release_id <= :upper_release
  ORDER BY release_id, item_no
  LIMIT :page_size
)
SELECT p.item_no, m.* FROM page AS p
JOIN md.minute_rev AS m
  USING (shard_id, instrument_id, trade_date, minute_end_at, release_id)
ORDER BY p.release_id, p.item_no;
```

单股按桶号和证券 ID 查询，PostgreSQL 可裁剪到一张子表。多股先按桶分组，在同一 W 下按 API 的全局键排序并取一页，全市场日线使用 `(trade_date,instrument_id)` 作续读键；按桶执行时须归并有序结果后才截取页长。工行日线示例如下。因子和覆盖分别按同一 W 选版，完整导出以证券与交易日历展开预期日期，再关联报价、因子及停牌证据。

```sql
WITH latest AS (
  SELECT DISTINCT ON (instrument_id, trade_date) *
  FROM md.daily_bar_rev
  WHERE shard_id = :shard_id AND instrument_id = :instrument_id
    AND trade_date BETWEEN :from_day AND :to_day
    AND release_id <= :watermark
  ORDER BY instrument_id, trade_date, release_id DESC
)
SELECT * FROM latest WHERE NOT is_retracted ORDER BY trade_date;
```

**已有数据与将来扩容。** 首次建空库时先建路由和 128 张子表，再从工行冻结输入导入。若已有未分表的行情库，用新父表按固定 W 回填包括修订及墓碑的全部版本，追平 W 之后的提交；短暂停写时按证券核对行数、内容摘要及发布指针，再一起切换读写，保留旧表供回退。版本 1 的桶集合固定。更换表空间可搬迁整个桶；将来若改变桶数或哈希规则，启用新的路由版本，按上述流程迁移并同时切换索引。已有游标若不能在新布局重读原发布位置，则更换 epoch 并按第 6 节返回过期状态。

## 5. 写入和修订怎样保证一致

**一个发布号代表一次对外可见的数据库提交。** 每个供应商响应有独立的 `batch_id`；一个发布可合并多批输入，也可从大批中拆出多次限量发布。清单保留批次、行号和发布号的对应关系。不同接口可分别发布，同一张日线可以先处于“已报价、因子待补”，后续因子到齐再成为“可复权研究”。

1. **领取任务。** 先按市场、交易日、接口、固定证券分组和目标轮次合并重复任务，再按第 2.2 节分配可用账号并以短租约领取，递增租约代数。将重叠订阅分解为相同的证券键后再组批，网页、策略、Agent 的订阅集合可不同。历史回填、实时采集及当日补漏共用账号池和配额账本，供应商调用在数据库事务外进行。
2. **接收和校验。** 保存有效载荷、采集时间和解析口径。校验证券、时段、范围、单位、报价边界、重复行、分页完整性。完整日历需含闭市日。无法判断响应是否完整时，已核实的数据可标为部分覆盖，其余留作待补。
3. **决定是否接受更正。** 先验证任务代数和适用范围。相同键有可信的上游修订号时按上游顺序；没有上游顺序时，每个键域串行协调实时/补取任务。对来源不一致、先发后到的旧批和相互冲突的并行观测，保留来源，安排一次带新代数的定向复取。优先级和取舍理由写入发布清单。凭到达时间直接覆盖会把较新的报价退回旧值。
4. **原子发布。** 解析和大批分片先完成。短事务内锁住唯一的 `publish_head` 行，重查租约与当前版本，令 `W = head + 1`。跨桶按确定顺序逐项分配 `item_no`，写入改变的事实、墓碑、相应的分钟发布索引、覆盖状态和 `publication`，将 head 改为 W，再提交。未改变的重复观测只记采集审计。多表共同更正可以同一 W 发布。发布头按批上锁，全市场扩容前测锁等待时间，回填主动让出批间空隙。[PostgreSQL 行级锁](https://www.postgresql.org/docs/17/explicit-locking.html)
5. **消费确认。** 研究端在自己的事务内写入证据、计算状态和消费位置，成功后再推进游标。跨库使用可重放的至少一次投递；幂等键含 `epoch,trade_date,release_id,item_no`。消费者在两次写入之间崩溃，可以从上一个已提交位置重读。

两类回归必须保留。一是 A→B→A 的供应商更正，同一个数值可以在三个发布时点中的两次出现，因此仅与**当前有效值**比较，不能拿历史内容摘要作全局唯一键。二是两个写事务分别取得序号 41、42，若 42 先提交、消费者先看到 42，普通自增 ID 的 `id > 42` 会漏 41。本设计通过同一发布头串行提交水位，数据库序列仅用于内部身份。重复网络请求可能发生在“上游已响应、本地进程尚未记账”的崩溃缝隙，验收区分并发请求合并与数据库只生效一次。[PostgreSQL 序列语义](https://www.postgresql.org/docs/17/functions-sequence.html)

### 盘后归档与分钟轮换

| 阶段 | 可见行为和恢复动作 |
| --- | --- |
| 盘中 | 定时请求已闭合分钟。按交易时段、标的名单与已收分钟找缺口，按需用当日接口补取。日线查询的归档上界仍是上一已归档交易日 |
| 收盘待发布 | 批量请求正式日线、因子与停复牌。正式日线缺失留 `pending_daily`；有完整停牌证据记 `suspended`；报价与停牌并存则输出报价并附冲突。只有分钟齐全且量额口径相符时做对账，保留差异和原因 |
| 归档发布 | 以该日历史在市证券集合核对覆盖，持久化已到、停牌、待补及冲突清单，再发布该日归档水位。可发布明确标作 `partial` 的批次供查询，要求完整数据的任务按证券检查 `research_ready`。日线只能来自正式日线源，一个证券当日最终视图至多一条 |
| 轮换 | 已发布归档清单且待补工作已持久化后，封存交易日。交接期结束时先将该日标为过期，之后回收当日发布索引和其他短期引用，再在 128 个固定桶内按日期小批删除事实，最后清理孤立的分钟原文。按日期和桶记录进度，重复清理可续跑。归档失败时保留旧日数据并告警 |
| 跨日追赶 | 缓存已轮换时，旧日增量接口明确返回过期。Java 按证券、所需时段调 `stk_mins` 生成有版本的临时补数包，研究侧保存所需证据；补数包到期回收。权限不足或历史未覆盖时返回缺口及原因。历史补取不能证明旧分钟当年首次发布时的值 |

**建议轮换默认值。** 正常情况下保留 D 和 D−1 两个交易日的分钟。D−1 已完成归档时，在 D 的日终轮换中回收 D−1。读请求在同一数据库快照内检查该日是否可读并查询一页；旧游标在交接期可读到封存水位，到期后统一返回 410。发布与封存锁定同一交易日状态行，过期日禁止再写在线分钟。迟发正式日线、因子仍可发布日频修订。研究端单独冻结信号所需的分钟原值、因子和可用时点。

## 6. HTTP 读取契约

沿用主规划的两个只读入口。鉴权主体、查询参数、模式与排序方式纳入游标校验，游标由服务签发，客户端按原样回传。每一页都带实际覆盖、单位映射版本、请求范围和当前发布位置。批量条数、字节数和超时都有上限，首轮在工行联调中选定限值。

| 请求 | 返回与分页规则 |
| --- | --- |
| `GET /v1/market/daily-bars?symbols=601398.SH&from=2006-10-27&to=2026-12-02` | 首次固定 `dataVersion=(epoch,W)`；按 `(trade_date,instrument_id)` 键集分页。每股交易日带原价、成交量额、单位、可空因子、归档/覆盖状态、来源和版本。无报价日允许 `bar=null`。返回 `lastArchivedDate`、`lastQuotedDate` 和缺口，避免把最后一根报价误作交易日历终点 |
| 同一日线接口的 `projection=source-tables-v1` | 研究端兼容导出：明确请求 `part=daily/adj_factor/trade_cal/suspend_d`，各 part 共用首个响应的 W；按该表完整自然键分页。提供供应商字段的原始表示、币种/单位、来源和请求区间，日历返回范围内所有自然日。兼容适配器按旧快照的字段投影和排序重建内容摘要 |
| `GET /v1/market/intraday-minutes?tradeDate=D&symbols=...&mode=snapshot` | 首次固定同日上界 W，返回每个已闭合分钟在 W 时的最新有效值。完整翻页后提供 `resumeCursor` 表示 W **整批已读完**。适合启动或恢复后的基线加载；全市场读取可省略证券过滤 |
| 同一接口的 `mode=changes&cursor=...` | 绑定交易日、筛选指纹和数据库代际，按 `(release_id,item_no)` 返回新增、更正、撤回及业务时间。每轮读取固定上界，翻页含批内位置；读完一轮后游标推进至本轮上界末尾，即使本轮该股票没有命中，也能继续拉取 |

例如，某股 09:31 的分钟在 09:32 首次发布，此后消费者已看到 10:04 的行情。10:05 补数改变了 09:31 的成交量，两条记录的分钟键相同，后者有新的发布位置。持有 10:04 后消费游标的研究端仍能收到该更正，从受影响的分钟重算；早先冻结的信号保留原值。该例说明协议行为，所用时刻不代表实测延迟。

**错误与过期。** 日期区间或证券过滤与游标不匹配返回 `400 CURSOR_SCOPE_MISMATCH`；尚未发布、停牌、权限缺失、待补通过覆盖状态明确区分；暂时不能服务可返回 `503` 和重试提示。跨日轮换或数据库恢复使游标不可继续时返回 `410 CURSOR_EXPIRED`，带 `epoch`、最早可用交易日/位置、当前日快照入口和建议回补的旧范围。恢复流程先对齐旧日缺口，再从新日快照的水位接增量。

**版本与证据。** `dataVersion` 是行情库可重读的发布上界，`snapshotId` 是消费者对具体证券、区间、来源及输入内容的摘要，`runId` 标识一次策略运行。三者分别保存。恢复到早于已发水位的数据库时先更换 epoch，再开放 API；历史研究仍引用冻结的输入。仓库现有工行报告的散列还依赖数据源名和小数字符串表示，因此重建时保留单位、字面值和来源，`retrieved_at` 继续排除在该散列外。[输入快照实现](../market_research/data.py) · [研究运行与逐日变化](../market_research/experiment.py)

## 7. 容量、性能和运维

**用一分钟收盘后的突发量选机器。** 下表只是容量算例。假设 5,500 只股票、每年 245 个交易日、每只每天 240 个有效分钟桶，不含指数、停牌和修订。实际规模须按每日历史在市名单、交易时段模板及供应商标签统计。工行实验库还含逐日结构回放，其文件大小不能直接充当行情行宽。

| 项目 | 计算 | 假设下的量级 |
| --- | --- | ---: |
| 三年股票正式日线 | 5,500 × 245 × 3 | 4,042,500 行；因子另估相近规模 |
| 全覆盖单日分钟 | 5,500 × 240 | 1,320,000 个业务键 |
| 一次分钟闭合带来的写入 | 每只股票一条 | 5,500 行突发，摊到一分钟约 92 行/秒 |
| 10% 证券覆盖的单日分钟 | 550 × 240 | 132,000 个业务键 |
| 128 桶内两个交易日的分钟事实 | 1,320,000 × 2 × 1.05 × 320 B | 约 0.89 GB（十进制）。这里 **5% 修订率、320 B 含桶内索引的平均行宽均为假设**。全局发布索引、原文、WAL、临时文件及备份另计 |

采购或扩容前分别测每类表大小。用日线、因子、当日分钟各自的 `pg_total_relation_size` 除以**实际版本行数**获含索引/TOAST 行宽；分区表累加叶分区。磁盘预算单列各层平均行宽 × 行数、压缩原文、延迟轮换积压、WAL 生成峰值、临时空间、基础备份及其保留期。不把 WAL 或备份空间混入行情表行宽。[PostgreSQL 数据库大小函数](https://www.postgresql.org/docs/17/functions-admin.html#FUNCTIONS-ADMIN-DBSIZE)

5,500 只股票平均每桶约 43 只。上线前按真实目录统计每桶证券数、分钟行数和写入峰值，比较最忙桶与中位桶，并记录 128 桶清理一日数据产生的 WAL、死元组、autovacuum 耗时和回收期间的查询延迟。工行单股样本用于核对路由和内容；全市场负载需要多证券样本。

用 2026-11-29 的本地股票目录快照检查分布。取目录内所有状态，按完整证券代码去重，以快照代码作为初始路由码，5,930 个代码覆盖全部 128 桶，每桶 32 至 72 个，平均 46.33 个。这次统计衡量证券数量。实际分钟写入量还取决于停牌、采集覆盖和修订次数。

**扩面门槛建议。** 以工行→一批股票→沪深北历史在市范围逐步测量。记录实际授权、覆盖率、上游批量上限、重试和网络时延。每分钟所需请求下界约为 `ceil(目标证券数 / 单请求实际可用证券数)`，另加补漏及重试预算。当日整段补数的响应行数取决于时段长度。无法在配额内覆盖的证券显式登记，避免把采集不足当作无行情。

多账号上线时按账号别名和接口观察在途请求、单位窗口尝试数、限频次数、待补分片数与最老任务等待时间。容量按各账号经核实可独立使用的额度估算，再取共享额度、网络并发与发布吞吐中最紧的约束。用多个证券在同一分钟闭合的实测结果决定扩面规模。

上线前用完整交易日的负载回放量测入站到提交的 p95/p99、发布锁等待、提交行数、变更积压年龄、按 W 翻页耗时、日终归档时长、WAL 增量和共实例研究请求延迟。建议首轮评审指标为：在目标覆盖量下，供方已返回的一个分钟批次 p95 于 10 秒内发布；单股三年日线和 1,000 条分钟变更分页的服务端 p95 各在 500 毫秒内；下个闭合分钟前可追平一般积压。均需在目标硬件、实际网络和并发读取下验证，供应商自身延迟单列。

**访问和恢复。** 数据库迁移所有者、行情写角色、读取 API 角色分离。研究端只取得 HTTP 读取权限，采集凭据留在 Java 进程；运营面只留脱敏的批次号、范围和错误码。发版前验证数据库备份能恢复到隔离实例，用恢复后的最新日线发布号、行摘要、覆盖状态和研究快照复核一致性。若共用实例，物理基础备份和 WAL 的恢复范围为整个集群，单独恢复行情库先在隔离实例做时间点恢复，再迁回行情库。物理备份会在保留期内包含已轮换分钟，应与容量、授权及销毁周期一起配置。[PostgreSQL 备份与时间点恢复](https://www.postgresql.org/docs/17/continuous-archiving.html)

**网络层验收。** 经 `HttpServer` 路由请求工行冻结日线与分钟样本，检查 JSON、分页游标和非法参数的 400 响应。模拟 TuShare 断开一次连接，核对 `HttpClient` 每次实际重发均有独立采集记录。注入上游超时和 JDBC 慢查询后检查线程栈，确认 JDBC 等待只出现在数据库工作线程。读取队列耗尽时应返回 503，恢复后重读同一发布版本应得到相同数据。联调时一并验证端口占用、正常停机和重启。

## 8. 工商银行验收和实施顺序

2026-12-05 已通过共享行情服务采得工行 12 月 2 日全部 240 根历史分钟线，并在研究端冻结。按北京时间回放，10:00 有 30 根，11:30 有 120 根，15:00 收盘为 9.10 元。历史包保留取得时间和原始摘要，盘中实时发布另行记录。驾驶舱同期补采视图显示 5,582 只在册股票中有 1 只个股报价，6 项指数中有 5 项日收盘价。[驾驶舱及回放入口](market-data-service-architecture.html#cockpit-replay)

**首版联调记录（2026-12-05）。** 在 Windows 本机用 Spring Boot 服务向原生 PostgreSQL 17.12 导入工行冻结快照。Python 从 HTTP 接口按同一发布水位取回四张源表，内容 SHA-256 与原快照一致。对原实验库与重新计算的实验库双向逐行比对，4,863 条日线、A–E 五组结果及 4,863 个观察日的回放记录均相同。TypeScript 读端独立取回 4,863 根日线。双账号请求时间重叠和共享限额已用本机模拟上游验证，生产配额和全市场负荷仍待实测。[复核方法与启动命令](../market-data-service/README.md)

| 交付 | 验收输入 | 通过条件 |
| --- | --- | --- |
| 1．日频表、导入和只读 API | 601398.SH，2006-10-27 至 2026-12-02，已冻结的四张源表 | 7,342 条自然日日历、4,885 条因子、4,863 根日线和 29 条停复牌事件；4,885 个开市日中有 22 个停牌无报价日、0 个未解释缺口。保留 3 个有成交且有停牌标记的冲突日 |
| 2．两个研究端对接 | 工行首日原始收盘 3.28 元、因子 1.0、成交 25,825,395.62 手；末日收盘 9.1 元、因子 2.6 | Python 仍可还原手数，TypeScript 仍得到首日 2,582,539,562 股，末日固定后复权收盘 23.66 元。旧快照未收录成交额，此次等价验收仅比较已有字段。新增金额从正式源取数 |
| 3．冻结、翻页与重跑 | Python 使用相同来源、原始精度和旧字段投影；翻页中途插入一次历史因子修订 | 旧投影 SHA-256 为 `63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27`。固定 W 的所有页不受修订影响，新 W 能取得新因子。固定 `chan-l0-strict/1` 复跑 A–E，A 组 217 笔已确认、0 已确认段，4,863 个观察日的末日与期末计算相符。新规则另做版本对照 |
| 4．工行分钟实采与恢复 | 实际授权的 `rt_min`、当日补数与历史分钟；同时启动两个消费者 | 同一分钟只需一份采集结果。覆盖迟到旧分钟、更正 A→B→A、重复批、撤回、进程提交前后崩溃、旧租约迟到、跨日过期。游标追赶后，最后版本与快照一致。真实分钟验收另取样本，旧日线实验不能代替 |
| 5．盘后、扩面和运维 | 正式日线晚于分钟，另测停牌、因子缺失、截断响应和恢复副本 | 只在有正式日线时报价，同一业务日不重复；缺数可补，覆盖分母包含历史退市证券；研究端能在分钟轮换后打开昨日信号原证据。完成日终核对和实际负载测试后扩大覆盖 |

**多账号验收与第 1 项一同进行。** 用工行冻结的四张源表模拟同一来源下两个账号的响应，按互不重叠的日期分片，控制响应顺序，确认两个账号的请求时间重叠。注入限频、无分钟权限、旧租约迟到及重启，分别核对单账号接手、共享额度冷却和任务恢复。完成后仍应得到 4,863 根日线；保留原始来源、精度和投影时，快照摘要应与第 3 项一致。随后用两个实际授权账号分别采样，核对权限与实得配额。若实际来源不同，分别保留来源并比较标准化行情字段。

**分表验收。** 导入工行冻结行情，验证 4,863 根日线、4,885 条因子、29 条停复牌分别落在各自的 069 表，交易日历从共享表读取。同一 W 导出后核对旧摘要。用 `EXPLAIN (ANALYZE, BUFFERS)` 检查单股读只触及 069 子表。再选异桶证券交错发布分钟、更正和撤回，跨页对比完整结果，确认无漏项、无重复。轮换一天后验证旧游标过期，另一交易日仍可续读，四类事实的各 128 张子表继续存在。

**2026-12-05 隔离验证结果。** 在 PGlite 的 PostgreSQL 17.4 内存实例中执行随文建表脚本，四个父表各建成 128 张子表。导入工行冻结样本后，4,863 根日线、4,885 条因子、29 条停复牌均落在 069，期末收盘 9.10 元，固定后复权收盘 23.66 元。单股查询的执行计划只访问 `daily_bar_rev_069`。用三个不同桶的模拟分钟数据验证了固定水位跨页读取、更正和撤回，同时验证了错桶写入、重复发布位置与悬空发布指针均被数据库拒绝。原生 PostgreSQL 的生产负载和清理耗时留待联调测量。

**评审先定三项。** 第一，是否采用“现有 PostgreSQL 实例＋独立行情库”及数据库内压缩原文作为起点。第二，分钟交接保留几个交易日、归档积压最多预留多大空间，以及研究端须冻结哪些证据。第三，用哪些账号和接口授权、哪些交易所样本及哪台主机测并发配额与发布延迟。其他策略开发可以继续使用既有实验，行情服务按上述验收逐步替换输入。[工行实测数据](market-research-data.md) · [工行实验报告](icbc-experiment.md) · [Web 端单位转换](../src/data/ashares/tushare.ts)

# A 股研究控制台

日常操作见[图文使用手册](http://127.0.0.1:8000/guide/)或[离线 PDF](../web/public/guide/console-guide.pdf)。控制台侧栏的「使用手册」可随时打开网页版。

控制台使用 TradingAgents v1.0.0 的研究引擎。离线模式使用五条合成日线和确定性模型，可以在安装依赖后断网运行。Tushare 研究模式由服务端模型按问题调用行情、财报和其他投研数据。数据查询接口也可独立运行。[新版研究接口复核](v1-research-contract.md)

## 全市场监控驾驶舱

侧栏的[全市场监控驾驶舱](http://127.0.0.1:8000/#view=monitor)支持按名称、拼音或代码选择沪深北股票。进入个股可查看日 K 线、对比行业与市场、打开该股的研究记录，以及按行情快照、规则版本和观察截止日查找已发布的回放。

侧栏的[服务运行监控](http://127.0.0.1:8000/#view=service-metrics)从 OpenTelemetry SDK 读取 Java 进程、JVM、HTTP 服务端和 TuShare 上游调用指标，本机没有 Collector 时也能查看。

「全市场监控驾驶舱」中的「日终增量采集监控」按交易日查询 PostgreSQL 中的日线、复权因子、停复牌任务。当天自动刷新，也可选择历史日期查看。每类分别统计应采、已完成、库存、缺失和异常，停复牌成功且当天无记录时计为「无事件」。在异常明细中可查看股票、原因及可用的 Trace ID。[任务表与遥测配置](../market-data-service/README.md#行情服务的-opentelemetry-监控)

在「服务运行监控」的系统指标下方打开「行情采集监控」，选交易日，再点日线、复权因子、停复牌或盘中 1 分钟卡片。可按股票代码和采集结果筛选，展开单股查看最近五次执行的账号别名、起止时间、耗时、结果和可用的 Trace ID。各卡片始终显示全组统计；执行尚未开始时，时间栏显示「—」。

日终组按股票显示已结束、成功及最终失败数。分钟组按到期的“股票 × 分钟”计算覆盖率，单股明细可查看最新已收分钟和首个缺口。盘前、午休及休市按交易日历处理；迁移前已经清理的分钟历史若无覆盖凭证，显示待核实。可用[工行 2026-12-02 采集明细](http://127.0.0.1:8000/#view=service-metrics&date=2026-12-02&dataset=daily&symbol=601398.SH)对照库存与执行记录。[设计稿与示例](market-collection-monitor-design.html)

[工商银行个股页](http://127.0.0.1:8000/#view=monitor&symbol=601398.SH)保留了上市以来的固定后复权实验报告。选择“打开行情回放”可以核对五个起点的期末结构，并在 A 组逐日查看当时可见的证据。回放入口随本机已导入的实验库出现。其余股票可查询行情，有实验库后会列出相应回放。全市场日终加工、分钟盯盘和跨级别提醒的建设顺序见[合并后的开发主规划](market-research-engine.md)。

将已完成的格式 1 实验库放入 `.research/market-research/<实验目录>/experiment.sqlite`，刷新个股页即可查看。已有的 `reports/icbc-20261202/experiment.sqlite` 也可直接读取。若实验保存在其他位置，可在启动服务前设置 `RESEARCH_MARKET_EXPERIMENT_DIR` 指向其上级目录。股票归属、观察截止日和规则版本取自库内清单。同一只股票可以有多次实验。

装入工行基准实验后，运行 `python -m unittest discover -s server/tests -p test_icbc_market_monitor.py -v`。验收用例按原报告的数据摘要匹配实验库，核对五组期末结果、上市首日可见行情和末日回放。回放页可通过“当前证据链接”重新打开同一实验、观察日和结构对象。

## 研究框架与连续研究

在侧栏打开「研究框架」，或从个股驾驶舱进入该股的框架视图。选择缠论和实验起点 T0 后，可以查看该状态已发布的观察日 T1、规则版本、数据版本与结构图。工行 A 组支持逐日回放，B 至 E 组保留期末快照。[工商银行研究框架](http://127.0.0.1:8000/#view=frameworks&framework=chanlun&symbol=601398.SH)

框架 HTTP 目录为 `GET /api/research/frameworks`。本地 MCP 客户端可从仓库根目录用 `bun --no-env-file src/web/extensions/mcp-framework-server.ts` 启动只读工具。它默认连接 `http://127.0.0.1:8000`，其他地址通过 `RESEARCH_CONSOLE_URL` 配置。先用 `list_framework_states` 取得状态编号，再用 `query_framework_state` 或 `query_framework_events` 指定观察日读取同一份数据。

从 `POST /api/research/tasks` 新建研究后，响应携带 `sessionId` 和 `runNumber`。后续调用 `POST /api/research/sessions/{sessionId}/runs`，传入研究日期 `date` 和问题 `question`，即可在原会话追加一轮。客户端重发同一提交时复用 `Idempotency-Key`。每轮独立保存报告与证据，`GET /api/research/sessions/{sessionId}/history` 按时间顺序从新到旧列出各轮运行，原有任务报告地址继续可用。

续问继承会话的证券、数据来源和工作流配置。服务端从同一会话读取至多三轮已成功且研究日期符合本轮截止日的历史问答，每轮原问题和报告正文各取至多 2,000 字。本轮证据由当前研究重新采集，早期报告仍可按原任务编号查阅。

## 本地启动

### 一键启动全部服务

已安装项目依赖的 Windows 工作站可双击仓库根目录的 [start-all.cmd](../start-all.cmd)。启动器先接通研究库所需的 SSH 隧道，检查或启动 Java 行情服务，再检查或启动 FastAPI。网页、研究任务执行器和行业轮动调度沿用控制台的本机配置。默认入口为[研究控制台](http://127.0.0.1:8000/)和[行情健康检查](http://127.0.0.1:8091/health)。

```powershell
.\start-all.cmd -NoBrowser
```

首次使用需要准备项目 Python 环境、npm 依赖、JDK 17+ 和行情用 PostgreSQL 17。缺少 Web 构建产物时，启动器执行前端构建；缺少行情 JAR 时使用 Maven 打包。通过 `-SshTarget <SSH别名>` 或 `RESEARCH_SSH_TARGET` 指定研究库的 SSH 目标。新启动的控制台从环境变量 `MARKET_DATA_URL` 读取本次核验的行情地址；已运行的进程沿用启动时的环境。[行情库和多账号配置](../market-data-service/README.md)

需要固定本机配置时，可以创建 Git 忽略的 `.research/start-all.psd1`。下面示例中的文件路径相对于仓库根目录。已有行情服务可复用先前的签名密钥；使用受保护的本机文件或 `MARKET_DB_PASSWORD` 和 `MARKET_CURSOR_SECRET` 环境变量保存凭据。

```powershell
@{
    MarketDbUrl          = 'jdbc:postgresql://127.0.0.1:5432/marketdata'
    MarketDbUser         = 'marketdata'
    MarketDbPasswordFile = '.research/market-db-password'
    CursorSecretFile     = '.research/market-cursor-key'
}
```

也可在该文件设置 `SshTarget` 和 `JavaHome`。若启动器需要管理已初始化的本机行情 PostgreSQL，可同时指定 `PgCtl`（pg_ctl.exe 路径）、`PgData`（集群数据目录）、`PgPort`（与行情连接地址相同的端口）。使用远程数据库或由 Windows 服务管理 PostgreSQL 时，可省略这三项。

新安装若未设置游标签名密钥，启动器会在 `.research/services/cursor.key` 生成密钥并在后续启动时复用。该目录也保存行情服务的启动日志。行情端口可通过 `MARKET_PORT` 指定，控制台端口使用 `-ConsolePort`。如需切换本机配置，可用 `-LocalConfigPath` 指定其他 PSD1 文件。

### 单独启动研究控制台

已配置的 Windows 工作站可双击桌面的「启动 A股研究控制台.cmd」。入口调用仓库中的 [start-console.ps1](../scripts/start-console.ps1)，复用或启动本地服务，确认可以读取研究记录后打开默认浏览器。在已安装依赖的 Windows 电脑上，也可以直接运行 `.\scripts\start-console.ps1`。通过 SSH 转发访问云数据库时，使用已验证主机指纹、可凭密钥登录的 `-SshTarget <SSH别名或用户@主机>`，脚本会按需建立隧道。加 `-NoBrowser` 可只启动并检查服务。

在仓库根目录执行以下命令。需要 Node.js 22 或更新版本、npm 和 Python 3.11 或更新版本。根目录的 npm 锁文件包含运行 TypeScript 研究子进程所需的 Bun。

```powershell
npm ci
npm --prefix web ci
npm --prefix web run build
py -3 -m venv .venv
.\.venv\Scripts\python -m pip install -r server/requirements.txt
.\.venv\Scripts\python -m uvicorn server.api:app --host 127.0.0.1 --port 8000
```

macOS 和 Linux 使用 `python3 -m venv .venv` 创建环境，虚拟环境中的 Python 路径为 `.venv/bin/python`。

打开 [本地工作台](http://127.0.0.1:8000/)，选择「发起研究」，使用离线样本 `600519.SH`、截止日 `2026-11-20` 和一个研究问题。提交后会进入「像素研究室」。任务页提供四个视图。

- **研究概览**显示研究问题、工具调用和引用摘要。切换「K 线」和「区间表现」可核对同一份行情证据。KLineChart 展示蜡烛与成交量，日、周、月均由本次快照聚合；Apache ECharts 展示各日收盘价相对首个有效收盘价的变化。图表与明细显示同一数据来源、截止日和价格口径。五日合成样本从 101 元到 105 元，涨幅为 3.96%。
- **执行轨迹**按引擎事件关联 Agent、委派和工具调用。展开「节点耗时」可查看起止时间和并行关系，展开事件记录可核对失败或中断发生的位置。
- **像素研究室**在中央议事桌显示研究问题。实际启动的 Agent 入座，有公开汇报、计划或提问时会出现发言气泡。旁边的「议事记录」按事件顺序区分发言、工具返回与错误。点「回放」、拖动进度条或逐条切换可以回看当时的现场，点证据编号可核对来源。历史任务使用保存的事件，回放不会重新运行研究。
- **研究报告**保留原版正文和引用编号。点击编号可查看对应工具返回的证据，已留存日线快照的证据支持「定位行情图表」。历史任务可从「研究记录」重新打开；要按同样条件发起新的研究，可选择「复用研究条件」并提交。

图表只读取当时被工具写入证据库的日线。老任务仍展示已保存的报告和事件；缺少快照时，行情区显示空态。缩短研究截止日会同步改变报告、图表和表格中的观察范围。

## 研究工作流

阶段五提供五个可独立运行的专项研究工作流，均支持离线样本和 Tushare。日线证据、确认时间、日终披露和计算口径可以随报告保存。[专项研究操作与规则](specialist-research.md)

「发起研究」可以选择工作流。「通用研究」保留原有个股、市场及绑定快照的研究方式。「行情证据复核」适用于单只股票，依次读取复核方法、取得截止日内的日线、计算核验结果并撰写报告。想先看完整过程，可选离线模式、`600519.SH`、截止日 `2026-11-20`，提问“请复核区间涨跌幅和数据缺口”。[工作流目录](http://127.0.0.1:8000/#view=workflows) · [发起研究](http://127.0.0.1:8000/#view=new)

目录列出可用数据源、角色、技能、工具和执行节点。任务保存提交时的工作流版本。报告中的行情来源可回看原始 K 线，复核工具的来源可展开计算结果。复核任务重试使用原配置，原版本不可用时会提示按现有版本发起新任务。旧记录按其已保存的事件和证据显示。

开发者可按行情复核的实现注册自己的工作流，并用同一个研究入口验证工具、证据和报告。[接入研究扩展](research-extensions.md)

## 市场广度与行业轮动

要按历史日期复核专项信号、保存评估结果或关联人工成交，请使用[历史回放与组合操作说明](history-and-portfolio.md)。

这两种研究按日期查询。在侧栏选择分析、数据来源和起止日期即可读取行情。点击「带入研究」会将已展示的快照交给 Agent。也可以在「发起研究」中把研究范围切到「A 股市场」，直接提问。报告引用和研究概览均能打开当时的图表和明细。

- **市场广度**按交易日读取沪深北股票日线，统计上涨、下跌、平盘、净上涨家数和成交额。上涨占比的分母为当日有有效涨跌幅的股票数。页面同时列出报价覆盖数与缺失数，休市日、开市但无报价的日期有不同处理。单次最多 31 个自然日。[打开市场广度](http://127.0.0.1:8000/#view=breadth) · [Tushare 日线字段](https://tushare.pro/document/2?doc_id=27)
- **行业轮动**以申万 2021 版一级行业为范围，用热力图比较各行业每日涨跌。选择观察日可核对前五更换率、排名相关性、涨跌幅最大差、成交额占比及窗口内连续入榜天数。前五行业后续 1、5 个交易日的等权表现只在相应交易日已到期且价格齐全时展示。单次最多 366 个自然日，最早起始日为 2021-12-13。[打开行业轮动](http://127.0.0.1:8000/#view=rotation) · [Tushare 申万日线](https://tushare.pro/document/2?doc_id=327)

行业轮动先读取申万一级行业目录和上交所交易日历。区间内少于 31 个交易日时，按开市日读取 `sw_daily`，筛出目录中的一级行业。更长区间按行业读取历史序列。若某行业缺少当日涨跌幅，热力图保留空值，该日完整排名留空。临时网关错误会自动重试一次。若某一天仍遇到临时故障，系统会用同一天作为起止日期补查，并核对返回日期。最终失败时，页面和运行日志会列出接口及原因。

### 下个交易日回榜提醒

打开「行业轮动」，页面顶部直接显示下一交易日的观察名单。服务在每个开市日北京时间 18:45 起检查收盘数据。浏览器可以关闭，本地 Web 服务需要运行。若当时关机，在目标交易日 09:30 前启动也会补算。日历或行情暂缺时每隔 15 分钟重试。目标交易日开盘后，旧提醒标为历史快照。

日榜为申万 2021 版 31 个一级行业的涨跌幅前五。每个行业独立统计截至上一个收盘日的近 365 个自然日。在观察到「榜外 → 入榜 → 离榜 → 再入榜」后，才把两次入榜起点之间的交易日数计入均值。至少需要 5 个完整间隔。若行业仍在榜外，且到目标日的间隔首次达到或跨过均值向上取整的天数，就列入「首次到期」。连续两期的快照用于核对阈值变化，同一轮榜外只计一次首次提醒。首次启动或停机造成上期缺失时，已超过当期阈值的行业列为「此前已到期」。表中另列从离榜到回榜的平均榜外天数，以及本轮连续榜外天数。

服务复用数据库中已保存的 Tushare 行情，遇到缺少完整排名的交易日会先补查。每个目标日保留一份盘前快照。该日收盘并生成下一期后，页面显示上期提示行业是否实际重回前五。数据源为 [Tushare 交易日历](https://tushare.pro/document/2?doc_id=26) 和[申万行业日线](https://tushare.pro/document/2?doc_id=327)。

## K 线指标与标注

在「研究概览」打开行情证据，可以选择日、周、月周期，切换成交量、MA 或 BOLL，以及 MACD 或 RSI。指标依赖所选周期内的有效数据，短窗口可能尚未形成完整指标。快照含复权因子时，前复权以快照期末因子为基准，后复权使用当日价格乘当日因子。成交量保持原单位。旧快照按实际保存的字段展示。[Tushare 复权因子](https://tushare.pro/document/2?doc_id=28)

可对证据图添加文字、线段、矩形，并逐项显示、隐藏或删除。研究中的图层设置按任务、证据编号、周期和复权口径保存。重新打开同一视图可以继续编辑，多页面同时编辑时会检查版本。投研数据查询页的标注保留在当前视图中。

## 个股、行业和市场相对表现

在「相对表现」选择一只股票、起止日期和市场指数。默认市场基准为沪深 300（`000300.SH`）。行业留空时，系统按申万历史纳入、剔除日期寻找覆盖整个区间的一级行业。展开「核对行业归属记录」可查到纳入日期及截至研究日已生效的剔除日期。遇到行业变更、记录缺口或归属不唯一时，可以缩短区间，或手动指定要比较的行业。手选行业会标注为比较基准。最长查询区间为 366 个自然日。[打开相对表现](http://127.0.0.1:8000/#view=comparison) · [申万行业成分](https://tushare.pro/document/2?doc_id=335)

三条线从首个共同有效的交易日开始，基日涨跌幅为 0%。个股用当日收盘价乘以当日复权因子，再与基日的相应值比较。行业和市场指数使用收盘点位。页面按最后一个共同有效日给出区间表现，并以百分点列出个股相对两个基准的差额。期间缺少的观测留空，可展开「逐日数据明细」核对收盘价、因子和指数点位。[复权因子](https://tushare.pro/document/2?doc_id=28) · [申万指数日线](https://tushare.pro/document/2?doc_id=327)

例如，`600519.SH` 在 2026-09-01 至 2026-09-30 的一次 Tushare 查询中，共有 21 个观测日。个股区间涨跌幅为 −3.15%，历史归属的申万食品饮料指数为 −2.58%，沪深 300 为 −5.50%。按未舍入的数值求差，个股分别落后行业 0.57 个百分点、领先市场 2.35 个百分点。[打开示例查询条件](http://127.0.0.1:8000/#view=comparison&mode=tushare&symbol=600519.SH&from=2026-09-01&asOf=2026-09-30)

点「带入研究」会将本次查询快照关联到新任务。报告的证据引用可以重新打开当时的三线图和逐日明细，数据库保存原始比较结果，后续行情修订不影响这份证据。离线合成样本提供相同的操作流程。

## Tushare 投研数据

服务端通过 `TUSHARE_TOKEN` 读取令牌，使用兼容网关时将 `TUSHARE_BASE_URL` 设置为 SDK 的完整 HTTPS 地址，两个值须来自同一服务。未设置网关时默认使用官方地址 `https://api.tushare.pro`。本地 Bun 子进程也能读取仓库根目录被 Git 忽略的 `.env`。凭据只供服务端使用。工作台发起完整研究还需配置研究模型。[模型配置](models.md)

| 数据 | 可查询的接口 |
| --- | --- |
| 基础、行情与估值 | 上市股票概况、沪深交易日历、股票日线、每日估值指标、复权因子、涨跌停价、停复牌 |
| 财务 | 利润表、资产负债表、现金流量表、财务指标、业绩预告、业绩快报、审计意见 |
| 资金与交易 | 个股资金流、融资融券、龙虎榜、大宗交易 |
| 股东与公司行动 | 十大股东、十大流通股东、股东户数、已公告实施的分红、回购进度 |
| 指数与行业 | 指数日线、指数成分及权重、申万行业指数 |
| 公告与研究 | 公司公告标题及发布时间、券商研究报告与盈利预测字段 |

在工作台侧栏打开「投研数据」，按名称或接口名找到要查的数据。在「股票名称或代码」中输入“平安银行”、`PAYH` 或 `000001`，点选结果即可查询。输入“沪深300”可在指数目录里比较同名结果，输入“银行”可在申万目录里查看分类和层级。可用方向键和回车选择，也可直接输入完整代码。沪深交易日历按交易所选择。[打开投研数据](http://127.0.0.1:8000/#view=data)

同一浏览器标签页会分别记住最近选过的股票、指数和申万指数。切到其他数据集时，表单会带入相应标的，并沿用适用的日期区间和返回条数。打开已有查询链接时，优先采用链接中的条件。「发起研究」选择 Tushare 时也可按名称选股。离线研究继续使用内置样本。

股票目录来自 `stock_basic`，包含沪深北人民币股票及接口返回的历史状态。指数来自 `index_basic`。申万目录将 SW 市场指数与 `index_classify` 的 SW2021 一级、二级、三级行业按代码合并，保留层级与发布状态。目录名称和状态取自最近一次同步，历史数据仍使用查询表单中的截止日。具体日期能否取得行情或权重取决于对应数据接口的覆盖。[股票列表](https://tushare.pro/document/2?doc_id=25) · [指数基本信息](https://tushare.pro/document/2?doc_id=94) · [申万行业分类](https://tushare.pro/document/2?doc_id=181)

服务在本地搜索和翻页。首次同步后，目录保存到本机，默认位置为 `.research/instruments`。重启可复用已保存的目录；超过六小时后仍可搜索上次结果，服务同时在后台刷新。页面会标明沿用目录的同步时间。首次加载失败时可重试，或使用完整代码查询。

例如选择「每日估值与交易指标」，输入 `000001.SZ`，将起止日期都设为 `2026-09-30`，即可核对平安银行当日的收盘价、市盈率和市净率。查询后可从结果打开预填的研究表单，在确认问题后提交给 Agent。报告中的证据保留研究运行当时的快照。[打开估值查询条件](http://127.0.0.1:8000/#view=data&dataset=daily_basic&symbol=000001.SZ&from=2026-09-30&asOf=2026-09-30)

在结果中，日线配有 K 线和成交量，估值和资金数据可切换走势指标。财报可按报告期与披露日期切换，股东和指数成分可按快照日期比较返回记录中的占比，券商研报可按标题查看机构和预测期。交易日历支持按交易所、月份核对开市与休市；未返回的日期单独标识。每项数据都保留带中文名称、原字段和单位的明细表。

完整目录返回各接口的代码、日期规则、原生字段、单位和官方文档编号。直接查询与 Agent 工具使用同一适配器。模型可调用 `price_history` 获取 K 线，调用 `tushare_dataset` 比较估值、业绩、股东等数据。[本地接口目录](http://127.0.0.1:8000/api/data/tushare/datasets) · [官方积分与权限](https://tushare.pro/document/1?doc_id=108)

直接读取单日行情无需模型。以下示例可在本地 API 文档中运行，或从仓库根目录调用 CLI。[交互式查询](http://127.0.0.1:8000/docs#/default/data_query_api_data_tushare_query_get)

```powershell
.\node_modules\bun\bin\bun.exe scripts/tushare.ts --list
.\node_modules\bun\bin\bun.exe scripts/tushare.ts daily 000001.SZ 20260930 20260930
.\node_modules\bun\bin\bun.exe scripts/tushare.ts income 000001.SZ 20260930
```

接口通过 `fields` 对应 `rows` 中的列。`matched` 为此次响应中符合条件的行数，`truncated` 表示只保留了部分结果。默认最多展示 50 行，可调整为 1 至 200 行。空表表示该条件下没有可见记录，鉴权、限流及服务故障会返回错误。股票日线原表的 `vol` 是手，研究图表的成交量是股，两者差 100 倍。[日线字段说明](https://tushare.pro/document/2?doc_id=27)

截止日按上海日期处理。财务数据以披露日期核对可见性，保留报告期和修订信息；公告、研报和公司行动按各自发布时间筛选。当前上市公司概况只能查询当日状态。历史查询仍依赖供应商保留的版本，留存的证据记录的是本次查询时供应商提供的数据。

本项目兼容网关在 2026-11-26 的联调中，28 项里有 27 项在至少一组查询条件下返回了记录。`000001.SZ` 在 2026-09-30 的日线收盘为 11.57 元，成交量为 104,535,745 股，估值表的 `pe` 为 5.2665、`pb` 为 0.4795。上市公司公告 `anns_d` 多个样例均收到成功空表，账号能否取得公告正文或标题未获证实。Tushare 将该数据集列为单独授权。[上市公司公告权限说明](https://tushare.pro/document/2?doc_id=176)

## 任务、配置与研究记录

「研究设置」可以保存默认行情来源、在线模型、研究深度和主 Agent 步数上限。发起 Tushare 研究时可以单独选择模型和深度。模型列表由服务端配置提供，实际步数同时受深度、工作台设置和服务端预算约束。离线通用研究使用两步，行情证据复核需要四步。每个新任务的「提交时的研究配置」可以查看这次实际采用的参数。[打开研究设置](http://127.0.0.1:8000/#view=settings)

提交后任务先写入数据库。同一数据库最多同时执行两项，其他任务按入队顺序等待。在任务页点「取消排队」可立即取消，点「停止研究」会在执行进程停止后显示「已取消」。失败或取消的任务可点「重试研究」。每次重试生成独立记录，可往返查看前后两次尝试。重试沿用原任务的配置快照。旧版本任务没有快照，首次重试会按当时的工作台设置生成快照。如需修改问题或换参数，可用「复用研究条件」另开一项。

「研究记录」支持按股票代码、任务状态或两者组合查询。代码可填 `600519` 或 `600519.SH`。筛选和页码会保存在页面地址中，复制链接或刷新可回到同一组结果。[打开研究记录](http://127.0.0.1:8000/#view=history)

默认数据库为 `.research/console.sqlite3`，本地启动会同时运行任务执行器。API 与执行器也可拆分部署，共用 SQLite 文件或 PostgreSQL 数据库。仅重启 API 时，排队任务仍在库中，独立执行器可以继续工作。执行器失联且租约到期的任务标为失败，由用户决定是否重试，以避免重复消耗在线模型用量。[独立执行器与 Docker Compose 部署](console-deployment.md)

本机可以将一行 SQLAlchemy 连接地址保存到 Git 忽略的 `.research/database-url`，API 和独立执行器都会在启动时读取。显式设置的 `RESEARCH_DATABASE_URL` 优先。连接 PostgreSQL 需在项目 Python 环境中安装 `psycopg[binary]`。密码可由 libpq 的 `passfile` 提供。通过 SSH 转发数据库端口时，先连接隧道，再启动控制台。

| 请求                                    | 返回                                                                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/research/workflows` | 返回已安装的工作流、版本、适用范围、最低步数和公开扩展目录 |
| `POST /api/research/tasks` | 接收 `mode, symbol, date, question`。可通过 `workflowId` 选择流程，省略时使用 `general`。在线任务可传 `modelProfile, depth`。返回 HTTP 202 和任务 ID。携带相同 `Idempotency-Key` 重发同一提交可取回原任务，复用该键提交不同请求返回 409 |
| `POST /api/research/tasks/{id}/cancel` | 取消排队任务，或请求停止运行中任务。返回实际状态 |
| `POST /api/research/tasks/{id}/retry` | 从失败或已取消的任务创建关联重试。支持 `Idempotency-Key` |
| `GET /api/research/tasks` | 按创建时间倒序返回任务。支持 `symbol`、`status`、`limit` 与 `offset`，数据库先筛选再分页 |
| `GET /api/settings`、`PATCH /api/settings` | 查询服务端支持的模型与默认值，更新新任务的默认参数 |
| `GET /api/research/tasks/{id}/evidence` | `series` 存放 K 线快照。可选的 `tables`、`comparisons`、`markets` 对应投研表格、相对表现、市场广度及行业轮动。`extensions` 保留注册工具的结构化输出、来源和上游证据编号，均按证据编号对应报告引用 |
| `GET /api/data/ashares/market/{kind}` | `kind` 为 `breadth` 或 `rotation`，参数为 `mode`、`from`、`asOf`。返回 `market` 与 `snapshotId`；提交任务时传入 `marketId`、`symbol="A股市场"` 及相同来源和截止日 |
| `GET /api/data/ashares/rotation-watch` | 获取当前回榜提醒、生成状态和已保存的盘前快照 |
| `POST /api/data/ashares/rotation-watch/refresh` | 请求检查当期提醒，返回 202；同一目标交易日复用首次生成的快照 |
| `GET / PUT /api/research/tasks/{id}/evidence/{evidence}/chart/{period}` | 按周期与 `adjustment` 读取或更新图表设置。写入携带上次读取的 `revision`，并发修改返回 HTTP 409 |
| `GET /api/data/tushare/datasets` | 可查询的数据集、适用标的、字段与口径 |
| `GET /api/data/tushare/instruments` | 通过 `kind=stock/index/industry` 选择目录，`q` 搜索，`offset` 和 `limit` 分页。返回条目、匹配数、目录总数、同步时间和缓存状态 |
| `GET /api/data/tushare/query` | 输入 `dataset`、`asOf`，按需提供 `symbol`、`from`、`limit`，读取一次表格 |
| `GET /api/data/ashares/comparison` | 输入 `mode`、`symbol`、`from`、`asOf`，可选 `benchmark`、`industry`。返回 `comparison` 与 `snapshotId`；发起研究时可通过 `comparisonId` 绑定已保存的快照 |
| `GET /api/research/tasks/{id}` | 任务输入、状态、错误信息、配置快照、前次尝试与直接重试的 ID |
| `GET /api/research/tasks/{id}/events` | `status` 通知排队、执行和停止状态。`progress` 携带引擎事件，SSE ID 为原生 `seq`。重连支持 `Last-Event-ID`，读完后以 `terminal` 通知终态。模型内部推理增量不存储 |
| `GET /api/research/tasks/{id}/report`   | 原生 `Report` 结构，未就绪或失败返回 HTTP 409                                                                                    |

## 服务运行日志

在侧边栏点「运行日志」，默认的「服务输出」显示应用实际写出的日志。每条记录有时间、级别、logger 名称和消息。异常记录可以展开调用堆栈。可以按 logger 名称、错误文字或任务 ID 搜索，再打开关联的研究任务。切换到「请求记录」可以查看 API 方法、路由、状态码和耗时。[打开运行日志](http://127.0.0.1:8000/#view=logs)

Python 服务使用标准 `logging`。模块内调用 `logging.getLogger(__name__).info(...)` 即可记录带参数的消息，在 `except` 中调用 `logger.exception(...)` 可一起记录异常。项目的 `server` 记录器默认级别为 INFO，启动服务前设置 `RESEARCH_LOG_LEVEL=DEBUG` 可以查看其调试输出。Uvicorn 的服务日志、研究子进程（`research.engine`）和投研数据查询（`tushare.cli`）也进入同一页面。子进程标准错误与传递研究事件和报告的标准输出使用独立管道。

本机保留最近 14 天、最多 20,000 条。连接云端研究库时，日志保存在本机 `.research/service-logs.sqlite3`。研究库使用 SQLite 文件时，日志默认与该文件同目录。`RESEARCH_LOG_PATH` 可指定 API 和同机独立执行器共用的路径。写入前会遮蔽已配置的凭据和敏感字段。新采集的应用输出从本版启动时开始，旧记录仍可查询。

接口 `GET /api/system/logs` 支持 `kind=output|request|all`、`since`、`until`（含时区）、`level`、`source`、`query` 与 `limit`（1–100）。省略 `kind` 时兼容原有调用，返回所有类型。结果按新到旧排列，把 `nextCursor` 作为下一次的 `before` 可以继续翻页。

## 回归验证

在项目虚拟环境中执行以下命令。Python 用例启动真正的本地 HTTP 服务和研究子进程，覆盖成功、失败、游标续读与服务重启。Bun 用例覆盖数据适配和模型工具循环。

```powershell
.\.venv\Scripts\python -m unittest discover -s server/tests -p "test*.py" -v
.\node_modules\.bin\bun test tests/ashares-data.test.ts tests/web-research.test.ts
.\node_modules\.bin\bun test web/tests
```

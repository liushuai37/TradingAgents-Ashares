# A 股研究控制台

控制台使用 TradingAgents v1.0.0 的研究引擎。离线模式使用五条合成日线和确定性模型，可以在安装依赖后断网运行。Tushare 研究模式由服务端模型按问题调用行情、财报和其他投研数据。数据查询接口也可独立运行。[新版研究接口复核](v1-research-contract.md)

## 本地启动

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

## 任务与存储

本地运行使用单个 Uvicorn worker，每次研究启动独立的 Bun 子进程，最多同时运行两项。默认数据库为 `.research/console.sqlite3`。也可安装 `psycopg[binary]` 并将 `RESEARCH_DATABASE_URL` 设置为 SQLAlchemy 的 `postgresql+psycopg` 连接串。每个数据库供一个控制台服务使用。

页面 URL 中的任务 ID 可用于重新打开任务。数据库保存输入、实际进度、终态及报告。服务重启后可读取已完成的报告，运行中断的任务会标为失败。REST 和 SSE 均使用同源路径。

| 请求                                    | 返回                                                                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/research/tasks`              | 接收 `mode, symbol, date, question`，返回 HTTP 202 和包含 `id` 的任务                                                            |
| `GET /api/research/tasks`               | 按创建时间倒序返回任务列表，支持 `limit` 与 `offset`                                                                             |
| `GET /api/research/tasks/{id}/evidence` | `series` 存放 K 线快照，有投研表格时另附 `tables`，按证据编号对应报告引用 |
| `GET /api/data/tushare/datasets` | 可查询的数据集、适用标的、字段与口径 |
| `GET /api/data/tushare/instruments` | 通过 `kind=stock/index/industry` 选择目录，`q` 搜索，`offset` 和 `limit` 分页。返回条目、匹配数、目录总数、同步时间和缓存状态 |
| `GET /api/data/tushare/query` | 输入 `dataset`、`asOf`，按需提供 `symbol`、`from`、`limit`，读取一次表格 |
| `GET /api/research/tasks/{id}`          | 任务输入、运行状态和错误信息                                                                                                     |
| `GET /api/research/tasks/{id}/events`   | `progress` 携带引擎事件，SSE ID 为原生 `seq`。重连支持 `Last-Event-ID`，读完后以 `terminal` 通知任务终态。模型内部推理增量不存储 |
| `GET /api/research/tasks/{id}/report`   | 原生 `Report` 结构，未就绪或失败返回 HTTP 409                                                                                    |

## 回归验证

在项目虚拟环境中执行以下命令。Python 用例启动真正的本地 HTTP 服务和研究子进程，覆盖成功、失败、游标续读与服务重启。Bun 用例覆盖数据适配和模型工具循环。

```powershell
.\.venv\Scripts\python -m unittest discover -s tests -p test_console.py -v
.\node_modules\.bin\bun test tests/ashares-data.test.ts tests/web-research.test.ts
.\node_modules\.bin\bun test web/tests
```

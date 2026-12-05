# V2 实施基线与验收顺序

**核查日期** 2026-12-05。**比较起点** `develop@c7dc435e84046d9f3f135abfe4c14174ec5d2c9c`。下文的“基线”指这个提交。实施中的新增模块应以工作树中的代码和实际验收结果另行核对。[总体设计 V2.0](TradingAgents-Ashares-Architecture-V2.0.md)

## 一个逻辑研究运行时

**V2 新业务采用 TypeScript 的 `Engine.ask` 作为共同执行入口。** 人工研究、信号触发、会话续聊共用这个入口，按 Run 单独构造工作流、工具集合、模型配置、额度和证据存储。FastAPI 继续作为应用服务和数据库事务边界。Python 确定性框架计算可以供 TypeScript 工具调用，无须让计算模块发起模型请求。下列核查支持这个实施方向。

| 入口 | 在基线中实际执行的路径 | 接入 V2 时的处理 |
|---|---|---|
| Web 研究与 SSE | FastAPI `start` 冻结输入并入队，`Workers` 领取租约，启动 Bun 子进程。`src/web/worker.ts` 读取请求并向父进程发送 JSON 行。`runResearch` 为本次执行创建 `EvidenceStore`，选择工作流、Provider、角色，最终由 `collectReport` 调用 `Engine.ask`。父进程逐事件入库并结算报告。 | 保留 `/api/research/tasks` 和现有报告、SSE、证据字段。将业务 sessionId 和本次 runId 从应用服务注入到执行上下文，按同一续聊协议接收人工或信号触发。 |
| TypeScript 命令行 | `src/cli/main.tsx` 根据参数选择 `Session.start` 或 `Session.resume`。无界面入口 `runHeadless` 调用 `session.ask`，最终进入同一个 Engine。`Session` 具备本地日志、占用锁和恢复能力。 | 复用执行与转录格式。业务会话目录与普通 CLI 会话目录隔离。普通 CLI 有删除命令，且文件写入失败时可降级为未保存会话；V2 业务档案必须持久并可审计。 |
| Python CLI / Python API | `cli/run.py::run_analysis` 构造 `TradingAgentsGraph`，Python 调用方可直接使用 `TradingAgentsGraph.propagate`。图按分析师与决策节点推进，有自己的检查点及输出。 | 保留原有入口、配置、历史文件和回归用例。新业务写操作在应用服务统一执行。需要从图中复用的研究视角封装为明确的工作流、Skill 或工具。跨语言输入、输出和取消语义需逐项验收。 |

执行入口见 [Web worker](../server/worker.py)、[Web 研究装配](../src/web/research.ts)、[CLI 会话](../src/engine/session.ts)、[Python 图入口](../tradingagents/graph/trading_graph.py)。

### 会话接入与历史兼容

- 分开保存 **ResearchSession**（业务档案）、**ResearchRun**（一次执行）、**ResearchReport**（关联某一次成功产生报告的执行）。保留原 task ID 与重试关系。迁移时以已有记录关联，留存可核实的时间和版本，不用当前代码重新生成旧报告、伪造旧原文或倒推实际成交。
- 创建、恢复与结束 Run 时，使用同一业务服务校验归属与权限。保留现有任务租约对迟到写入的拦截。恢复时加载最近有效检查点与之后的消息。压缩失败时保留原消息并记录失败原因。一个会话可有多份报告，每一份可独立打开。
- 交易、资金与风控变更须有显式用户授权。HTTP 与 MCP 调用同一条校验及事务路径，重复请求携带相同幂等键，保存原始指令和处理结果。ResearchRun 没有执行成交或发送券商指令的权限。

## 各阶段的现状与验证

下表是工程核查与验收条件。优先以工商银行 `601398.SH` 及可追溯的冻结版本完成小范围闭环；对于并发、断线、编辑冲突等异常，使用受控测试样例。

| 阶段 | 基线中已经具备 | 尚需实现及可复验的通过条件 |
|---|---|---|
| 1 · 架构与契约 | Java 行情服务负责采集和发布，研究代码独立；TS 有工作流、Provider、角色及只读 MCP 工具装配。 | 发布可查询的框架能力目录及公共状态、事件契约。用同一冻结样本，从两个消费者读取相同状态键与结果。改变证券、周期、T0、参数、算法或数据版本可区分结果；改变观察时点 T1 可查询对应历史证据。无实时更新能力的框架须公开其支持范围。 |
| 2 · 会话与证据 | 控制台任务有独立 ID、租约、幂等请求、事件序号、证据和报告；TS CLI 已有持久会话与上下文压缩。 | 用同一业务会话完成两轮研究并保留两份报告；中间重启进程，恢复后可查原消息、工具、版本和报告。并发会话不串证据；损坏检查点时从原记录恢复；业务会话可归档、无主动删除路径。 |
| 3 · 资金与实际持仓 | 人工成交支持幂等、费用、仓位与历史估值。基线的成交 `taskId` 可空，账户的净交易现金流可从买卖推得。 | 第一笔无会话的外部实际买入，单事务产生兜底会话、真实成交、监控；重复录入只产生一笔。追加、转出、卖出、费用分别可对账。持仓中移除必要监控应被拒绝。全卖后保留交易和会话。用迁移前无任务关联的成交验证升级。 |
| 4 · 模块化研究计算 | `market_research` 有冻结日线实验；`server/chanlun` 可从给定 K 线计算结构；`src/methods` 有专项方法。 | 以相同原始行情、复权、T0、T1 运行两套缠论，逐对象比较端点、候选/确认时点、中枢与层级；记录规则差异、保留可复现实例，再统一核心。两组不同参数可共存；驾驶舱和会话详情复用同一框架视图并能指向证据。 |
| 5 · 实时消费 | Java 发布分钟数据与变更。Python `minute_feed.consume` 能以消费游标和 SQLite 记录快照、更正及缺口。 | 在获授权的真实分钟源下保存工行开市样本。按事件顺序检验重复页、修订、撤回、游标过期、进程重启及午休。冻结同一发布版本，增量状态应与从同一输入全量重放的状态一致；变化可追到分钟及上层结构。未获得授权的源显示不可用。 |
| 6 · 驾驶舱与会话视图 | 已有市场广度、轮动、个股入口、估值快照与实验回放。 | 核对六个指定基准、沪深北量能及同比较时段、固定资产摘要、持仓和关注股轮播。停牌、无报价与平盘分开。切换股票只加载选中股专属视图；关闭浏览器后后台监控继续工作。打开旧报告还原其时点的持仓、行情及证据。 |
| 7 · 自动研究与通知 | 手工提交、工作流配置冻结、附件证据绑定和报告生成已有路径。 | 以一个框架触发并冻结该时点证据，同时装配其他选定框架；记录新闻、公告、政策、情绪、基本面和资金维度的实际来源或缺失。重复事件按策略去重，邮件失败可重试而不重复研究或覆盖报告。用本地邮件接收器验收投递行为。 |
| 8 · 文字与版本 | 仓库有方法 SKILL、参考资料、代码注册表及只读 MCP 连接器。 | 管理界面能修改白名单文字文件并记录版本；启动 Run A、修改材料、启动 Run B，分别能查出两次实际使用的原文。限制目录范围及文件类型，拒绝越权编辑、执行逻辑与权限变更。 |
| 9 · 交易复盘 | 有冻结证据的历史回放、事后评估、带费用的组合历史估值。 | 完整演练买入、增减仓、清仓、复盘、归档；另覆盖放弃交易的观察验证路径。关联初始信号、历史证据、实际收益、回撤和决策理由。验证复盘分别记录算法、规则、Agent 与实际执行问题，优化经人工审核与历史比对再发布。 |
| 10 · 扩展与容量 | Java 以 128 个桶分布行情事实，具备配额、重试与单股回放能力。 | 用明确规模、交易时段、机器和授权配额测量每分钟吞吐、积压、覆盖、恢复时间、存储增长。对照小样本全量复算验证长期归档与回测无未来信息，再接入更多框架。全市场容量应以负载报告判定。 |

存储与交易路径见 [研究数据库](../server/store.py)、[成交流水](../server/portfolio.py)、[历史回放与评估](../server/reviews.py)。计算与消费入口见 [缠论计算](../server/chanlun/engine.py)、[独立形态计算](../market_research/morphology.py)、[分钟消费](../market_research/minute_feed.py)。

## 本轮基线复验

命令在仓库根目录运行。测试使用临时数据库、离线模型或本机已安装的冻结行情；未调用远程模型或券商。

| 复验路径 | 命令 | 观察结果 |
|---|---|---|
| Web → worker → TS Engine → 证据及报告 | `.\.venv\Scripts\python.exe -m unittest -v server.tests.test_console.ConsoleTest.test_offline_events_report_resume_restart` | 1 项通过。真实 Uvicorn 与 Bun 子进程产出 5 根样例日线及引用；重启后报告与证据相同，SSE 按 Last-Event-ID 续读。这里验证了事件续读，长期业务会话续聊另行验收。 |
| 已注册工作流与只读 MCP | `.\node_modules\bun\bin\bun.exe test tests/workflow-runtime.test.ts tests/mcp-lifecycle.test.ts` | 9 项通过，覆盖已注册角色/工作流、取消、协议失败、子进程退出。 |
| 交易与已安装冻结行情 | `.\.venv\Scripts\python.exe -m unittest -v server.tests.test_portfolio.PortfolioTest.test_manual_fill_without_study_can_be_replayed_and_mixed_with_linked_fills server.tests.test_icbc_market_monitor.IcbcMarketMonitorTest.test_published_baseline_and_point_in_time_observations` | 2 项通过。证实旧成交可无研究关联，并核对工行截至 2026-12-02 的五个 T0；该次验收实际找到了冻结数据。 |
| Python LangGraph 的检查点与运行隔离 | `python -m pytest -q tests/test_graph_end_to_end.py::test_an_interrupted_run_resumes_from_its_checkpoint tests/test_graph_end_to_end.py::test_a_graph_reused_across_runs_keeps_no_run_state` | 已核查代码与现有测试。控制台使用的虚拟环境未安装 pytest、langgraph 与 langchain_core，本轮未执行这两项。 |

## 需要先明确的业务口径

2026-12-05 确认首版使用单账户，同股按策略独立维护仓位和成本。实际成交在对应策略内计算移动平均成本、费用和 T+1 可卖数量，账户层以各策略剩余股数和成本汇总。旧记录未标明策略时保留「未分配」。现金流水属于账户，支持期初、转入和转出。分红送配等资产事件的入账规则仍待确定。[操作与核算口径](ashares-console.md#单账户与分策略持仓)

接通信号触发前明确同一股票已有多个会话时的恢复规则。对分钟实测分别登记供应商授权、时间标签、覆盖与吞吐，冻结样本、模拟来源、真实盘中来源分别记录。T0、采样周期、结构级别、计算版本与显示区间分别保存，在差异校勘和验收通过后确定统一算法。外部材料的归档范围由来源授权决定；秘密凭据从采集及日志入口排除。

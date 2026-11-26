# v1.0.0 研究接口复核

上游基线为 `TauricResearch/TradingAgents` 标签 `v1.0.0`，提交 `da95d501c9363f0a58bb0ce5746a6d31cc15df2f`。下表列出 Web 控制台依赖的四处接口。

| 范围       | 基线路径与符号                                                                                                                                 | 控制台读取或调用的内容                                                                                                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 研究入口   | `src/cli/main.tsx` 的 `main`、`src/headless/run.ts` 的 `runHeadless`、`src/engine/engine.ts` 的 `Engine.ask`                                   | 新版以研究问题启动 turn。返回的 `Turn` 提供 `events`、`outcome`、`cancel()`。控制台使用 `auto` 模式，每个请求独立创建一个 Engine。                                                                                 |
| 事件流     | `src/contracts/events.ts` 的 `EventEnvelope`、`parseEnvelope`，以及 `Engine.ask` 中的 `envelope`                                               | 必填 `v, seq, ts, session, event`，另有可选的 `turn, run, parent`。版本为 1，`seq` 从 0 开始。用 `event.type` 区分事件；工具调用与结果按 `event.call` 对应。                                                       |
| 报告输出   | `src/cli/transcript-state.ts` 的 `reduceTranscript`、`src/cli/report/report.ts` 的 `lastReport`、`src/cli/report/layout.ts` 的 `Part`          | `turn.completed` 包含 `answer, usage, durationMs`，可选 `sources, missingCitations`。展示时沿用 CLI 的引用编号及报告结构，输出 `title, question, at, model, version, parts, sources`；计划模式还可能有 `earlier`。 |
| 数据源接口 | `src/data/capabilities.ts` 的 `DataProvider, PriceHistory, Quotes`、`src/data/router.ts` 的 `route`、`src/engine/factory.ts` 的 `createEngine` | 用 `providers` 注入本次研究可用的数据源。路由将返回值包装成带 `source, notes, after` 的 `Sourced`。工具执行后，`tool.completed` 可含 `source, asOf, evidence, preview`。                                           |

### 离线验收记录

`src/web/research.ts` 的 `runResearch` 使用内存会话和确定性 `ModelClient`。该模型先调用原版 `price_history`，再从该调用的 `EvidenceStore` 记录生成合成样本摘要。模型用量为 0。引擎和 CLI 报告转换器负责生成事件、引用编号和报告。

对 `600519.SH` 以 `2026-11-20` 为数据截止日运行，观察到如下 12 个事件。相同步骤可能多次发出模型及用量事件，实际数量取决于研究过程。

```text
 0  session.started
 1  turn.started
 2  agent.started
 3  model.step.completed
 4  usage.updated
 5  tool.called
 6  tool.completed
 7  model.text.delta
 8  model.step.completed
 9  usage.updated
10  agent.completed
11  turn.completed
```

样本报告包含 11 月 16 日至 20 日的五行合成收盘价和一条标注 `Offline synthetic A-share sample` 的来源。将截止日提前到 18 日，报告只含前三行。样本外请求产生 `tool.failed` 和 `turn.failed`；取消产生 `turn.cancelled`。并行发起两次研究得到不同的会话 ID。这些检查在禁止网络请求的进程内完成。

### Tushare 接入边界

`src/data/ashares/provider.ts` 的 `aShareProviders` 按研究日期封顶行情查询，向 Web 研究提供日线及日线派生的收盘报价。正式模式用 v1 配置选择研究模型，由 `createEngine` 接收单一 A 股 provider。缺少的能力由路由报告不可用。模型请求与行情请求使用各自服务端配置。

在替换两个 HTTP 服务响应的测试中，模型请求 `price_history` 时省略了结束日期。引擎以历史研究日设定工具的默认查询窗口，Tushare 适配器向 `daily` 请求的最后一天为 2020-11-20。下一步模型读到了返回的收盘价，最终报告的来源为 `Tushare`；报告生成时间来自本次执行的终止事件。运行 `bun test tests/web-research.test.ts tests/ashares-data.test.ts` 可复验。真实账号的数据权限、配额及在线模型输出需用相应凭据验证。

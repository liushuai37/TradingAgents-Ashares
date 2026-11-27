# 接入研究扩展

Web 控制台和 Python API 从同一份目录读取工作流说明，Bun worker 按所选标识调用已注册的工厂。省略 `workflowId` 会启动原有的 `general`。下文以 `price-review` 为例。可从[目录定义](../src/extensions/catalog.json)、[工厂装配](../src/web/research.ts)和[完整工作流](../src/extensions/price-review.ts)对照阅读。

## 从工具到报告

1. 用 `defineTool` 定义名称、输入和输出的 Zod schema，以及读取或计算数据的 `run`。返回结构化 `payload` 和实际来源 `provenance`。派生结果通过 `context.evidence.get(id)` 读取同次运行的上游证据。引擎据此记录输入编号，报告里可以从计算结果追溯原始数据。[日线核验工具](../src/extensions/audit-price-series.ts) · [原生工具注册表](../src/tools/registry.ts)
2. 在 `src/extensions/agents/` 添加角色文件，声明允许使用的工具和技能，在 `ResearchExtensions.roles` 注册相应的加载工厂。在 `methods/<方法名>/SKILL.md` 编写方法，把方法版本写在 frontmatter 的 `metadata.version` 下，参考材料可放入 `references/`。行情复核使用 `workflowRole` 核对角色声明与目录，并检查方法版本与 `catalog.skills` 中登记的版本一致。[角色与技能加载](../src/extensions/review-role.ts) · [复核方法](../src/extensions/methods/price-evidence-review/SKILL.md)
3. 在目录中声明工作流的标识、版本、支持范围、所需步数、角色、工具及节点，再在 `researchExtensions()` 中用 `register({ descriptor, prepare, hooks })` 关联实现。`prepare(ctx, descriptor)` 接收本任务的证据库、角色注册表、数据源和取消信号。创建原生 `ToolRegistry` 与 `Engine`，向引擎传入同一证据库，并返回 `{ engine, retainedTools, close }`。在 `retainedTools` 列出需要供控制台展开原始输出的扩展工具。日线沿用专用快照和图表。[注册接口](../src/extensions/registry.ts)
4. 按需使用 `before` 检查任务输入，`observe` 检查执行事件，`accept` 校验报告所引证据，`failed` 记录失败。`close` 负责释放本次任务的资源。如果工厂在返回前就遇到错误，需要在工厂里释放已经打开的连接。[复核工厂和 MCP 连接清理](../src/extensions/price-review.ts)

数据源工厂采用 `(asOf) => Providers` 签名。已安装的 `offline` 和 `tushare` 分别提供离线样本与 A 股实盘来源。需要替换实现时，在受信任的应用装配代码中调用 `vendors.register(id, factory)` 和 `bindVendor(mode, id)`。复核方法清单经本机 MCP stdio 获取，接入其他只读工具可以复用 `connectReadOnlyMcp`，绑定允许使用的工具名称和输入输出契约。[只读适配](../src/web/extensions/mcp.ts)

## 验证及版本

`tests/workflow-runtime.test.ts` 提供可运行的最小示例，注册自定义数据源、角色、工具和工作流，将注册表作为第四个参数传给 `runResearch`，验证报告引用、原始输出和失败时的清理。用以下命令运行相应测试。[完整示例](../tests/workflow-runtime.test.ts)

```powershell
.\node_modules\bun\bin\bun.exe --no-env-file test tests/workflow-runtime.test.ts tests/workflow-live.test.ts tests/workflow-audit.test.ts
```

在本地工作台中提交任务后，可以在「执行轨迹」核对节点、在「研究报告」查看引用和上游数据。API 创建任务时保存目录描述及版本。改变执行语义时应提升版本；旧报告继续读取保存的证据，重试已下线版本会收到 HTTP 409。未记录工作流的旧任务仍按通用研究重试。[控制台操作与 API](ashares-console.md)

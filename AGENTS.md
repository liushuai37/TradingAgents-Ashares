# TradingAgents-Ashares 开发规范（建议稿）

## 项目上下文

开始任务前阅读仓库 README 和现有规范。上游为 TauricResearch/TradingAgents，Fork 为 liushuai37/TradingAgents-Ashares。当前基线为 `v1.0.0`（`da95d501c9363f0a58bb0ce5746a6d31cc15df2f`）。`docs/v1-research-contract.md` 记录新版接口，`docs/project-handoff.md` 保留项目背景与旧版路线。

## 开发原则

- 保留新版研究引擎、工具循环及 CLI。优先复用，最小侵入。
- 此阶段聚焦研究入口、事件流、报告输出和数据源接口。Web 控制台先跑通离线研究，A 股正式行情使用 Tushare。后续阶段按确认的范围开展。
- 区分已有能力、待验证能力和拟新增能力。源码分析必须注明实际路径、符号和 commit。
- 数据适配与研究方法解耦；计算和规则由确定性程序执行，AI 负责解释及综合研究。
- 保留数据来源、时间、口径、缺失状态；历史研究不得使用未来信息。
- 不将研究信号视为已验证盈利策略，不实现自动下单。
- 不在代码、文档、日志或 Git 中保存 API Key、密码等凭据；使用环境变量或安全配置。
- 不覆盖已有用户改动；不擅自推送、合并或重置分支。新增依赖需说明理由。
- 每次任务报告改动文件、测试结果、未验证项及后续建议；不得伪造测试或行情。

## 当前阶段交付

验收从页面发起离线研究、查看实际进度和打开带来源的报告。FastAPI、React/TypeScript/Vite/Ant Design、SSE 的启动方式和存储配置见 `docs/ashares-console.md`。缺少外部凭据时使用明确标注的模拟数据，记录验证边界。

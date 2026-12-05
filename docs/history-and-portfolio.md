# 历史回放、战法评估与人工交易复盘

## 在同一研究上切换观察日期

从已完成的任务打开「历史回放与评估」，选择观察日期或移动时间轴。K 线只能看到这一天及之前的行情，一个周一形成、周三确认的分型从周三起才会出现。任务截止日才开放整篇报告。旧研究可以回放曾经保存的行情；当时没有留存的信号会显示为空。[打开回放](http://127.0.0.1:8000/#view=replay)

## 评估一组已确认信号

选择专项研究和 1 或 5 个交易日的窗口。可以选同一股票、同一来源、截止日更晚的研究作为验证快照。个股观察收益比较确认日收盘与观察期末收盘。费用和滑点以基点填写，1 个基点等于 0.01%。保存后可以按编号重开当时的结果、参数和历史交易条件。

多头情景以确认后的下一交易日开盘为入场参照，从入场日起再经过选定的交易日数，以当日收盘为退出参照。双边都计入所填费用及不利滑点。停牌、无量、缺少可核对的限价、入场触及涨停、退出触及跌停，或滑点价格落在当日可见范围之外时，保留原因。期间复权因子有变化或覆盖不足时，保留观察结果，情景收益留空。日线无法确定委托的排队位置、实际成交量或个人税费。未到期的观测单列。行业轮动核对信号日前五行业在到期日的等权表现，以及同期行业基准。[上交所交易规则](https://www.sse.com.cn/lawandrules/sselawsrules2025/stocks/exchange/c/c_20260424_10816482.shtml) · [每日涨跌停价格](https://tushare.pro/document/2?doc_id=183) · [停复牌信息](https://tushare.pro/document/2?doc_id=214)

## 按成交记录复盘组合

进入「交易复盘与组合」，选择离线或 Tushare 账本与估值日期。独立录入时，选择证券并填写交割单上的实际日期、时间、方向、股数、价格、总费用与当时的判断。有相关研究时，也可选择更早研究日的报告和证据编号。报告在成交之后才生成时，记录会标明属于事后关联。成交会按先后顺序重新核对可售数量与 T+1，重复提交可复用同一幂等键。[打开交易复盘与组合](http://127.0.0.1:8000/#view=portfolio)

组合按人民币、移动平均成本跟踪各标的股数、成本、净现金流、已实现和未实现盈亏。取估值日前研究中留存的未复权收盘价，显示来源和报价日期；持仓标的缺报价时，组合总市值及权重留空。净现金流仅包含录入的成交。分红、送转、入金和出金需要与交割资料另行核对。估值快照保留当时计算结果，新补录的历史成交不会改写已有快照。

| 接口 | 用途 |
| --- | --- |
| `GET /api/research/tasks/{id}/replay?asOf=YYYY-MM-DD` | 取得截至所选日可以展示的行情、图层、信号和市场观察 |
| `POST /api/research/evaluations` | 保存评估，接收 `taskId`、可选 `verificationTaskId`、`horizon`、`feeBps`、`slippageBps` |
| `GET /api/research/evaluations?taskId=...`、`GET /api/research/evaluations/{id}` | 查看研究的评估记录，或重开一个不可变结果 |
| `POST /api/research/portfolio/trades` | 携带 `Idempotency-Key` 录入人工成交，仅保存至所选模式的账本 |
| `GET /api/research/portfolio/trades/{id}/corrections` | 读取原始成交、当前修订号和历次回执，可用带时区的 `knownAt` 回看当时可见版本 |
| `POST /api/research/portfolio/trades/{id}/corrections` | 携带 `Idempotency-Key`、`expectedRevision`、`reason` 和完整 `replacement` 录入更正；`replacement: null` 作废该成交 |
| `GET /api/research/portfolio?mode=offline&asOf=YYYY-MM-DD` | 取指定日期的成交、持仓、估值及其快照编号 |
| `GET /api/research/portfolio/snapshots/{id}` | 重开对应的组合快照 |

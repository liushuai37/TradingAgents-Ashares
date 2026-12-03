# 工商银行实验的行情输入

`market_research.data` 只依赖 Python 3.11+ 标准库。工作区基线为 `24ea0947f2e1909607e83847a16d818c79725717`，当前检出没有 Tushare 运行时。另一个本地跟踪引用 `origin/dev/v1-web-ashares` 的 `c4a267c37eb7b13c9adc35efe5d79218694bddf0` 中，`src/data/ashares/tushare.ts` 的 `requestTushareTable`、`tushareDaily` 提供了兼容协议。本实现沿用其环境变量、按字段名解表和拒绝重定向的约定，直接读取原价、因子和交易日历，不依赖 Node 或 Agent。

## 采集与重放

在进程环境中配置 `TUSHARE_TOKEN`。使用兼容服务时设置经过验证的 HTTPS `TUSHARE_BASE_URL`，并用稳定的非敏感标识标注供应商。命令行与输出文件中均无需包含凭据。在仓库根目录运行以下命令。

```powershell
python -m market_research.data fetch --source tushare-compatible --check-suspensions --symbol 601398.SH --start 2006-10-27 --end 2026-12-02 --output reports/icbc-20261202/fetched.json
```

省略 `--end` 时，按上海时区的收盘时刻确定查询日期上限，再从交易日历取最后一个已结束的市场交易日为 T1。若服务商尚未发布 T1 的日线，元数据会分别显示 T1、最后实有报价日期和缺失日期。采集按 120 个自然日拆分三张主表，临时传输错误有限重试。停复牌查询按单只证券查询整个区间。新数据版本须使用新文件名，已有快照拒绝覆盖。

网络不可用时，准备单只股票、同一来源、同一日期范围的 UTF-8 CSV（可有 BOM，标题必需，行顺序不限）。从同一服务导出的列与下载路径兼容。

| 文件 | 必需列 | 口径 |
| --- | --- | --- |
| `daily.csv` | `ts_code,trade_date,open,high,low,close,vol` | 人民币原价；成交量单位为手 |
| `adj_factor.csv` | `ts_code,trade_date,adj_factor` | 与日线按代码及当日日期关联的后复权乘数 |
| `trade_cal.csv` | `exchange,cal_date,is_open` | 上交所为 SSE，必须包含闭市日；1 / 0 表示开市 / 休市 |
| 可选 `suspend_d.csv` | `ts_code,trade_date,suspend_timing,suspend_type` | 保留 S、R 与日内时段；空时段且当天只有 S 可解释全天无报价 |

```powershell
python -m market_research.data import --directory .cache/icbc-20261202 --source tushare-compatible --symbol 601398.SH --start 2006-10-27 --end 2026-12-02 --output .cache/icbc-20261202/reimport.json
```

供应商三张主表必须覆盖查询范围。若只有部分原始数据，可指定其真实覆盖范围，或导入完整日历以明确列出实际报价缺口。禁止凭上一交易日补造 K 线。`open/high/low/close` 的后复权值均取当日原价乘当日 `adj_factor`，使用十进制定点语义保留乘积精度。切换实验 T0 不重置乘数。

## 证据与质量状态

快照内嵌带日期与代码的原价、复权因子、交易日历及可选停牌记录，排序后由规范 JSON 计算 SHA-256。版本包含来源、日期范围、输入表和口径版本；相同文件的读取不会因重新执行而换版本。读取会重做校验并核对散列。快照创建时间单独保存。不同来源、格式化精度或数据修订应作为不同输入版本处理。

校验覆盖代码、同表同日唯一、自然日本身合法、日历连续、报价日必须开市、当日因子存在、OHLC 界限、数值有限、价格和因子为正、成交量非负。开放交易日无报价时，具备全天停牌记录的日期进入 `suspended_sessions`，其余进入 `missing_sessions` 并将覆盖状态标记为 `open_sessions_unresolved`。当供应商同时给出日线与未注明日内时段的停牌记录时，保留其原始日线并列入 `suspension_quote_conflicts`。即使日历覆盖完整，此类跨表矛盾仍需单独审查。

历史回放可以控制输入 K 线的截止日。此次下载是采集当天可见的资料版本，无法证明供应商以往逐日发布的复权因子和历史数据与该版本完全相同。要验证这一点，需在后续每次更新时归档当时可见的版本。

## 2026-12-03 实测记录

本地时间 13:35 已在用户指定的 Tushare 兼容服务完成 HTTPS 采集。上海仍在当日交易时段，最近一个完整交易日为 12 月 2 日。2006 年 10 月 27 日为上市首日，当天有实际成交数据。[发行人对上市日期的确认](https://www.icbc-ltd.com/icbc/%E5%B7%A5%E8%A1%8C%E9%A3%8E%E8%B2%8C/%E5%B7%A5%E8%A1%8C%E5%BF%AB%E8%AE%AF/%E4%B8%AD%E5%9B%BD%E5%B7%A5%E5%95%86%E9%93%B6%E8%A1%8C%E8%82%A1%E4%BB%BD%E6%9C%89%E9%99%90%E5%85%AC%E5%8F%B8%E5%85%AC%E5%B8%832006%E5%B9%B4%E5%B9%B4%E5%BA%A6%E4%B8%9A%E7%BB%A9.htm)

| 检查 | 实测结果 |
| --- | --- |
| 证券、采样、日期 | 601398.SH，日线，2006-10-27 至 2026-12-02 |
| 原始表行数 | 日线 4,863，因子 4,885，日历 7,342，停复牌 29 |
| 日期核对 | 4,885 个开市日由 4,863 个有报价日和 22 个停牌无报价日构成；未解释缺口 0 |
| 上市日原始收盘价 × 因子 | 3.28 × 1.0 = 3.280 元 |
| 截止日原始收盘价 × 因子 | 9.1 × 2.6 = 23.66 元 |
| 停牌标记与报价冲突 | 2007-04-04、2008-01-18、2008-03-26 均有正成交量，同时有未给出日内时段的 S 记录，保留 K 线并记入元数据 |
| 已固定的数据 SHA-256 | `63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27` |

正式源快照在 `reports/icbc-20261202/snapshot.json`，四张 CSV 在 `.cache/icbc-20261202/`，均为本机实验产物。已通过 CLI 从四张 CSV 独立重建快照并核对数据版本一致。供应商返回的停复牌信息与日线冲突的三天，目前未经交易所逐日公告交叉验证。成交量按供应商日线 `vol` 的常规交易时段口径，2026 年提供的盘后成交量另列于 `ah_vol`，本实验仅使用价格做结构计算。

字段定义以供应商接口为依据。[历史日线](https://tushare.pro/document/2?doc_id=27) · [复权因子](https://tushare.pro/document/2?doc_id=28) · [交易日历](https://tushare.pro/document/2?doc_id=26) · [每日停复牌](https://tushare.pro/document/2?doc_id=214)

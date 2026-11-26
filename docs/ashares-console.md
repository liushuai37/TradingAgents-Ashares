# A 股研究控制台

控制台使用 TradingAgents v1.0.0 的研究引擎。离线模式使用五条合成日线和确定性模型，可以在安装依赖后断网运行。Tushare 模式使用服务端选择的研究模型和 Tushare Pro 行情。[新版研究接口复核](v1-research-contract.md)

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

打开 [本地控制台](http://127.0.0.1:8000/)，保留默认的离线样本 `600519.SH` 和截止日 `2026-11-20`，点击「发起研究」。时间线会出现 `tool.called` 和 `tool.completed`。任务完成后点击「查看报告」，可见五个交易日的收盘价及编号来源。修改截止日可查看当时已经出现的样本行。离线模型按固定模板汇总日线。

## 正式行情

服务端从环境变量 `TUSHARE_TOKEN` 读取令牌，默认向 `https://api.tushare.pro` 请求 `daily`。使用兼容服务时可设置 `TUSHARE_BASE_URL`。正式模型沿用上游配置。环境变量更改后重启服务，在页面选择「Tushare」，输入带 `.SH`、`.SZ` 或 `.BJ` 的六位证券代码、截止日和研究问题。[模型配置](models.md)

当前提供未复权日线和截至研究日最近一次收盘报价。价格单位为人民币元，成交量从手换算为股。Web 任务只注入选定的一种行情源，缺数、鉴权错误或额度限制由工具报告。财报、新闻、实时分时行情仍待接入。[Tushare HTTP 协议](https://tushare.pro/document/2?doc_id=40) · [日线字段说明](https://tushare.pro/document/2?doc_id=27)

## 任务与存储

本地运行使用单个 Uvicorn worker，每次研究启动独立的 Bun 子进程，最多同时运行两项。默认数据库为 `.research/console.sqlite3`。也可安装 `psycopg[binary]` 并将 `RESEARCH_DATABASE_URL` 设置为 SQLAlchemy 的 `postgresql+psycopg` 连接串。每个数据库供一个控制台服务使用。

页面 URL 中的任务 ID 可用于重新打开任务。数据库保存输入、实际进度、终态及报告。服务重启后可读取已完成的报告，运行中断的任务会标为失败。REST 和 SSE 均使用同源路径。

| 请求                                  | 返回                                                                                                                             |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/research/tasks`            | 接收 `mode, symbol, date, question`，返回 HTTP 202 和包含 `id` 的任务                                                            |
| `GET /api/research/tasks/{id}`        | 任务输入、运行状态和错误信息                                                                                                     |
| `GET /api/research/tasks/{id}/events` | `progress` 携带引擎事件，SSE ID 为原生 `seq`。重连支持 `Last-Event-ID`，读完后以 `terminal` 通知任务终态。模型内部推理增量不存储 |
| `GET /api/research/tasks/{id}/report` | 原生 `Report` 结构，未就绪或失败返回 HTTP 409                                                                                    |

## 回归验证

在项目虚拟环境中执行以下命令。Python 用例启动真正的本地 HTTP 服务和研究子进程，覆盖成功、失败、游标续读与服务重启。Bun 用例覆盖数据适配和模型工具循环。

```powershell
.\.venv\Scripts\python -m unittest discover -s tests -p test_console.py -v
.\node_modules\.bin\bun test tests/ashares-data.test.ts tests/web-research.test.ts
```

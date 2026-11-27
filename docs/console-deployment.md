# 独立部署研究控制台

需要 Docker Engine 或 Docker Desktop（Linux 容器）与 Docker Compose 2.24 或更新版本。在包含 `compose.yaml` 的项目根目录运行：

```sh
docker compose up --build -d --wait
```

打开[研究控制台](http://127.0.0.1:8000/)，可以立即用内置离线样本发起研究。API 默认只监听宿主机回环地址。若本地开发版已经占用 8000，例如在 PowerShell 执行 `$env:RESEARCH_WEB_PORT="8010"` 再启动，然后打开 [8010 端口](http://127.0.0.1:8010/)。

## 服务和存储

| 服务 | 职责 | 健康检查 |
| --- | --- | --- |
| `api` | 提供 Web 页面、研究任务与设置接口、Tushare 查询，向数据库登记任务 | 读取一次任务列表，验证 HTTP 和数据库 |
| `worker` | 独立进程从数据库领取任务，监督每项研究的 Bun 子进程 | 检查调度器在成功访问数据库后更新的心跳 |
| `db` | PostgreSQL 17，保存队列、事件、报告、研究证据和设置 | 检查数据库 TCP 就绪状态，只在 Compose 内部网络提供服务 |

首次启动会生成随机数据库口令。API 和 worker 使用 `research` 数据库所有者账号。数据库文件和应用数据库口令使用配套的 `postgres-data`、`db-credential` 命名卷，请成对保留。研究数据目录（含已同步的证券目录）使用 `research-state` 命名卷。

```sh
docker compose ps
docker compose logs --tail 60 worker
docker compose down
docker compose up -d --wait
```

上述停止与再启动操作保留命名卷，已排队的任务可以继续领取，原任务仍可打开报告。执行中遭中断的任务保留记录，可在页面查看原因并重试。并行启动多个 worker 时，例如 `docker compose up -d --wait --scale worker=2`，进程共享数据库中的任务领取和运行额度。

## 在线模型和 Tushare

Compose 的 API 与 worker 在启动时读取项目根目录被 Git 忽略的 `.env`。继续使用服务端的 `TUSHARE_TOKEN`、`TUSHARE_BASE_URL` 和已经配置的模型环境变量。额外的模型档位可由管理员用 `RESEARCH_MODEL_PROFILES`（逗号分隔的模型标识）提供。可以通过 `RESEARCH_RUNTIME_ENV_FILE` 指向其他服务端环境文件。修改服务端环境后运行 `docker compose up -d --force-recreate api worker --wait`。离线模式允许省略环境文件。[模型配置](models.md) · [控制台的 Tushare 配置](ashares-console.md)

构建上下文按清单包含源码、依赖锁文件和随应用发布的素材。凭据文件、本机数据库和缓存不进入镜像。个人部署保持默认回环绑定。

## 验收与排障

使用 Python 3.11+ 在项目根目录运行下面的命令，可另外创建随机命名的临时 Compose 项目、宿主端口和数据库卷：

```sh
python scripts/check-compose.py
```

验收脚本先单独启动 API 与数据库，检查排队、取消和幂等重试，随后启动两个独立 worker，读取离线研究报告、证据和筛选结果。最后关闭并重新创建服务验证持久化，清理这个临时项目及其卷。它使用空的服务端环境文件和离线样本。

日常排查使用 `docker compose ps` 查看三个服务是否健康。队列一直等待时检查 worker，API 启动失败时先看数据库健康状态和配套口令卷。Compose 文件中用到的可选环境文件语法见[官方服务配置](https://docs.docker.com/reference/compose-file/services/#env_file)。

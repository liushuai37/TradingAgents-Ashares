import { DashboardOutlined } from "@ant-design/icons";
import { CollectionProgressMonitor } from "./CollectionProgressMonitor";
import { useMonitorSnapshot } from "./useMonitorSnapshot";
import "./market-monitor.css";

export type ServiceMetrics = {
  service: string;
  observedAt: string;
  jvm: {
    uptimeSeconds: number | null;
    heapUsedBytes: number | null;
    heapMaxBytes: number | null;
    threads: number | null;
    processCpuRatio: number | null;
    gcSeconds: number | null;
  };
  http: {
    requests: number;
    clientErrors: number;
    serverErrors: number;
    active: number;
    meanDurationMs: number | null;
  };
  tushare: { requests: number; errors: number; meanDurationMs: number | null };
};

const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

function measurement(value: number | null, unit: string) {
  return value === null ? "—" : `${decimal.format(value)} ${unit}`;
}
function memory(bytes: number | null) {
  if (bytes === null) return "—";
  return bytes >= 1024 ** 3 ? measurement(bytes / 1024 ** 3, "GiB") : measurement(bytes / 1024 ** 2, "MiB");
}
function uptime(seconds: number | null) {
  if (seconds === null) return "—";
  if (seconds < 60) return measurement(Math.floor(seconds), "秒");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小时 ${minutes % 60} 分` : `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

export function ServiceMetricsResults({ snapshot }: { snapshot: ServiceMetrics }) {
  const { jvm, http, tushare } = snapshot;
  return (
    <>
      <dl className="service-metrics-vitals">
        <div>
          <dt>JVM 堆内存（已用 / 上限）</dt>
          <dd>
            {memory(jvm.heapUsedBytes)} / {memory(jvm.heapMaxBytes)}
          </dd>
        </div>
        <div>
          <dt>JVM 活动线程</dt>
          <dd>{measurement(jvm.threads, "个")}</dd>
        </div>
        <div>
          <dt>进程 CPU 使用率</dt>
          <dd>{jvm.processCpuRatio === null ? "—" : percent.format(jvm.processCpuRatio)}</dd>
        </div>
        <div>
          <dt>运行时长</dt>
          <dd>{uptime(jvm.uptimeSeconds)}</dd>
        </div>
        <div>
          <dt>累计 GC 时间</dt>
          <dd>{measurement(jvm.gcSeconds, "秒")}</dd>
        </div>
      </dl>
      <div className="collection-table-scroll">
        <table className="collection-table">
          <caption>本次服务启动以来的请求统计</caption>
          <thead>
            <tr>
              <th scope="col">请求类型</th>
              <th scope="col">累计请求</th>
              <th scope="col">错误数</th>
              <th scope="col">平均耗时</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">
                HTTP 入站<small>当前处理中 {decimal.format(http.active)} 个</small>
              </th>
              <td>{decimal.format(http.requests)}</td>
              <td>
                4xx {decimal.format(http.clientErrors)} · 5xx {decimal.format(http.serverErrors)}
              </td>
              <td>{measurement(http.meanDurationMs, "ms")}</td>
            </tr>
            <tr>
              <th scope="row">TuShare 调用</th>
              <td>{decimal.format(tushare.requests)}</td>
              <td>{decimal.format(tushare.errors)}</td>
              <td>{measurement(tushare.meanDurationMs, "ms")}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="muted collection-meta">
        OpenTelemetry · {snapshot.service} · 采样于{" "}
        <time dateTime={snapshot.observedAt}>
          {new Date(snapshot.observedAt).toLocaleString("zh-CN", {
            timeZone: "Asia/Shanghai",
            hour12: false,
          })}
        </time>
        （北京时间）
      </p>
    </>
  );
}

export default function ServiceMetricsMonitor({ hash = "" }: { hash?: string }) {
  const { data, error, loading, refresh } = useMonitorSnapshot<ServiceMetrics>(
    "/api/market-monitor/service-metrics",
    true,
  );
  return (
    <div className="monitor-page">
      <header className="page-title">
        <span className="tile-icon"><DashboardOutlined aria-hidden="true" /></span>
        <h1 id="service-metrics-heading">服务运行监控</h1>
      </header>
      <section className="paper monitor-panel" aria-labelledby="runtime-metrics-heading">
        <div className="collection-toolbar">
          <h2 id="runtime-metrics-heading">系统运行指标</h2>
          <button type="button" className="plain-button" disabled={loading} onClick={refresh}>
            {loading ? "读取中…" : "刷新"}
          </button>
          <small className="muted">每 30 秒刷新</small>
        </div>
        {error && (
          <p role="alert" className="error-note">
            无法读取服务指标。{error}
            {data && "。以下为上次采样。"}
          </p>
        )}
        {!data && !error && <p role="status">正在读取服务指标…</p>}
        {data && <ServiceMetricsResults snapshot={data} />}
      </section>
      <CollectionProgressMonitor hash={hash} />
    </div>
  );
}

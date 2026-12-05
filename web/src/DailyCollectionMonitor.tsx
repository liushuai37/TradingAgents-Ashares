import { useState } from "react";
import { collectionReasons, collectionStates } from "./collection-labels";
import { collectionHref } from "./collection-route";
import { shanghaiToday } from "./dataset-query";
import { useMonitorSnapshot } from "./useMonitorSnapshot";

const datasets = { daily: "日线", adj_factor: "复权因子", suspend_d: "停复牌" };
const calendars = { unknown: "日历待确认", open: "开市", closed: "休市" };
const exchangeNames: Record<string, string> = { SSE: "上交所", SZSE: "深交所", BSE: "北交所" };
const scheduler = { disabled: "自动采集已关闭", idle: "采集未运行", running: "采集调度运行中" };

type Dataset = {
  dataset: keyof typeof datasets;
  expected: number;
  stored: number;
  complete: number;
  noEvent: number;
  suspended: number;
  missing: number;
  pending: number;
  running: number;
  failed: number;
  blocked: number;
  unplanned: number;
  unverified: number;
  issues: { symbol: string; state: string; reason: string; traceId?: string | null }[];
};

export type DailyCollectionReport = {
  tradeDate: string;
  asOf: string;
  source: string;
  cutoff: string;
  phase: "calendar_unknown" | "closed" | "before_cutoff" | "due";
  feedState: keyof typeof scheduler;
  exchanges: { exchange: string; calendar: keyof typeof calendars; targetSymbols: number }[];
  datasets: Dataset[];
};

const number = new Intl.NumberFormat("zh-CN");
const time = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function DailyCollectionResults({ report }: { report: DailyCollectionReport }) {
  const notes = {
    closed: "所选日期休市。",
    calendar_unknown: "交易日历尚未齐备，应采数仅计入已确认开市的交易所。",
    before_cutoff: `当日日终增量从北京时间 ${report.cutoff} 开始安排。`,
    due: `日终增量从北京时间 ${report.cutoff} 开始安排。`,
  };
  const issues = report.datasets.filter((d) => d.issues.length > 0);
  return (
    <>
      <p className="collection-overview">
        <strong>{scheduler[report.feedState]}</strong> · {notes[report.phase]}
      </p>
      {report.exchanges.length > 0 && (
        <ul className="collection-exchanges" aria-label="监控范围">
          {report.exchanges.map((ex) => (
            <li key={ex.exchange}>
              {exchangeNames[ex.exchange] ?? ex.exchange} · {calendars[ex.calendar]} · 股票池{" "}
              {number.format(ex.targetSymbols)} 只
            </li>
          ))}
        </ul>
      )}
      {report.exchanges.every((exchange) => exchange.targetSymbols === 0) && (
        <p className="muted collection-note">证券目录中尚无符合当日采集范围的股票。</p>
      )}
      <div className="collection-table-scroll">
        <table className="collection-table">
          <caption>按股票数统计，同一只股票在每个数据项单独计数</caption>
          <thead>
            <tr>
              {[
                "数据项",
                "已完成 / 应采",
                "已有数据",
                "待执行",
                "执行中",
                "未排期",
                "待核实",
                "缺失",
                "失败",
                "受阻",
              ].map((label) => (
                <th scope="col" key={label}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {report.datasets.map((row) => (
              <tr key={row.dataset}>
                <th scope="row">
                  {datasets[row.dataset]}
                  {row.dataset === "suspend_d" && row.complete > 0 && (
                    <small>已查无事件 {number.format(row.noEvent)} 只</small>
                  )}
                  {row.suspended > 0 && <small>已核实停牌 {number.format(row.suspended)} 只</small>}
                </th>
                <td>
                  {number.format(row.complete)} / {number.format(row.expected)}
                </td>
                <td>{number.format(row.stored)}</td>
                <td>{number.format(row.pending)}</td>
                <td>{number.format(row.running)}</td>
                <td>{number.format(row.unplanned)}</td>
                <td>{number.format(row.unverified)}</td>
                {(["missing", "failed", "blocked"] as const).map((state) => (
                  <td key={state} className={row[state] ? "collection-problem" : undefined}>
                    {number.format(row[state])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted collection-note">
        已有数据含历史入库记录。已完成按采集任务核算，包含已核实的停牌或无事件结果。
      </p>
      {issues.length > 0 && (
        <details className="collection-issues">
          <summary>查看待处理股票</summary>
          {issues.map((row) => (
            <div key={row.dataset}>
              <h3>{datasets[row.dataset]}</h3>
              <ul>
                {row.issues.map((issue) => (
                  <li key={issue.symbol}>
                    <a href={`#view=monitor&symbol=${encodeURIComponent(issue.symbol)}`}>{issue.symbol}</a>
                    {" · "}
                    {collectionStates[issue.state] ?? issue.state}
                    {issue.reason &&
                      issue.reason !== issue.state &&
                      issue.reason !== "not_scheduled" &&
                      ` · ${collectionReasons[issue.reason] ?? issue.reason}`}
                    {issue.traceId && (
                      <>
                        {" "}
                        · Trace ID <code className="collection-trace">{issue.traceId}</code>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          <small>每个数据项最多列出 20 只。</small>
        </details>
      )}
      <p className="muted collection-meta">
        来源 {report.source} · 查询于 <time dateTime={report.asOf}>{time.format(new Date(report.asOf))}</time>
        （北京时间）
      </p>
    </>
  );
}

export function DailyCollectionMonitor() {
  const [date, setDate] = useState(() => shanghaiToday());
  const today = shanghaiToday();
  const valid = Boolean(date) && date <= today;

  const {
    data: shown,
    error,
    loading,
    refresh,
  } = useMonitorSnapshot<DailyCollectionReport>(
    valid ? `/api/market-monitor/daily-collection?date=${encodeURIComponent(date)}` : null,
    date === today,
  );
  return (
    <section className="paper monitor-panel" aria-labelledby="collection-heading">
      <div className="collection-toolbar">
        <h2 id="collection-heading">日终增量采集监控</h2>
        <label>
          交易日期{" "}
          <input type="date" value={date} max={today} onChange={(event) => setDate(event.target.value)} />
        </label>
        <button type="button" className="plain-button" disabled={!valid || loading} onClick={refresh}>
          {loading ? "读取中…" : "刷新"}
        </button>
        {date === today && <small className="muted">每 30 秒刷新</small>}
        {valid && <a href={collectionHref({date})}>在服务运行监控查看逐股明细</a>}
      </div>
      {!valid && <p role="status">请选择今天或更早的日期。</p>}
      {valid && error && (
        <p role="alert" className="error-note">
          无法读取采集状态。{error}
          {shown && "。下表保留上次查询结果。"}
        </p>
      )}
      {valid && !error && !shown && <p role="status">正在查询日终采集状态…</p>}
      {shown && <DailyCollectionResults report={shown} />}
    </section>
  );
}

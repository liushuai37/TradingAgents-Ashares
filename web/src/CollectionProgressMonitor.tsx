import { Fragment, useState } from "react";
import { collectionReasons, collectionStates } from "./collection-labels";
import {
  type CollectionResult,
  collectionFilter,
  collectionHref,
  collectionResults,
  type CollectionDataset as Dataset,
  collectionDatasets as labels,
} from "./collection-route";
import { shanghaiToday } from "./dataset-query";
import { MinutePollingPlan, type MinutePollingPlanData } from "./MinutePollingPlan";
import MinuteReceiptPanel from "./MinuteReceiptPanel";
import { useMonitorSnapshot } from "./useMonitorSnapshot";

const datasets = Object.keys(labels) as Dataset[];
const pageSize = 20;
const phases: Record<string, string> = {
  calendar_unknown: "交易日历待确认",
  closed: "休市",
  before_cutoff: "未到日终排期",
  due: "已到日终采集时间",
  before_open: "等待首个分钟收盘",
  intraday: "盘中采集",
  lunch: "午间休市",
  after_close: "已收盘",
  expired: "历史分钟监控记录不可用",
};
const feedStates: Record<string, string> = {
  disabled: "自动采集已关闭",
  idle: "采集未运行",
  running: "调度运行中",
};
const fmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const localTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

type Timing = { startedAt: string | null; finishedAt: string | null; elapsedMs: number | null };
type Counts = { expected: number; succeeded: number | null; failed: number | null };
type Attempt = Timing & {
  api: string;
  round: string;
  slot: string;
  accountAlias: string | null;
  outcome: string | null;
  traceId: string | null;
};
type Stock = Timing &
  Counts & {
    symbol: string;
    state: string;
    reason: string | null;
    stored: number | null;
    attemptCount: number;
    attempts: Attempt[];
    firstMissingMinute?: string | null;
    latestMinute?: string | null;
  };
export type CollectionGroup = Timing &
  Counts & {
    dataset: Dataset;
    tradeDate: string;
    source: string;
    asOf: string;
    phase: string;
    feedState: string;
    matchedSymbols: number;
    pollingPlan?: MinutePollingPlanData | null;
    rows: Stock[];
  };

function duration(ms: number | null) {
  if (ms === null) return "—";
  if (ms < 1000) return `${fmt.format(ms)} 毫秒`;
  if (ms < 60_000) return `${fmt.format(ms / 1000)} 秒`;
  const s = Math.floor(ms / 1000);
  return [s >= 3600 && `${Math.floor(s / 3600)} 时`, `${Math.floor(s / 60) % 60} 分`, `${s % 60} 秒`]
    .filter(Boolean)
    .join(" ");
}
function Timestamp({ value }: { value: string | null }) {
  return value ? <time dateTime={value}>{localTime.format(new Date(value))}</time> : <>—</>;
}
function count(value: number | null) {
  return value === null ? "—" : fmt.format(value);
}
function finished({ succeeded, failed }: Counts) {
  return succeeded === null || failed === null ? null : succeeded + failed;
}
function units(value: number | null, expected: number) {
  return `${count(value)} / ${count(expected)}`;
}
function attemptOutcome(attempt: Attempt) {
  const key = attempt.outcome;
  if (!key) return attempt.finishedAt ? "未记录" : "执行中";
  if (key === "ok") return "成功";
  if (key === "split") return "已拆分";
  return collectionReasons[key] ?? collectionStates[key] ?? key;
}

type Selection = { date: string; dataset: Dataset; symbol: string; result: CollectionResult; offset: number };
export function progressPath(group: Dataset, selection: Selection) {
  const selected = group === selection.dataset;
  const params = new URLSearchParams({
    date: selection.date,
    dataset: group,
    offset: String(selected ? selection.offset : 0),
    limit: String(selected ? pageSize : 0),
  });
  if (selected && selection.symbol) params.set("symbol", selection.symbol);
  if (selected && selection.result !== "all") params.set("result", selection.result);
  return `/api/market-monitor/collection-progress?${params}`;
}
function useCollectionGroup(group: Dataset, selection: Selection, today: string) {
  const valid = selection.date && selection.date <= today;
  return useMonitorSnapshot<CollectionGroup>(
    valid ? progressPath(group, selection) : null,
    selection.date === today,
  );
}

export function GroupProgress({ report }: { report: CollectionGroup }) {
  const minute = report.dataset === "minute";
  const terminal = finished(report);
  const done = minute ? report.succeeded : terminal;
  const percent = done === null || !report.expected ? null : (100 * done) / report.expected;
  return (
    <>
      <span className="collection-primary-count">
        {minute ? "已覆盖 " : "已结束 "}
        {units(done, report.expected)}
        <small>{minute ? " 股分钟" : " 只"}</small>
      </span>
      {percent !== null && (
        <progress
          value={done ?? 0}
          max={report.expected}
          aria-label={minute ? "到期行情覆盖率" : "已结束占比"}
        />
      )}
      <span>
        {percent !== null && `${fmt.format(percent)}% · `}
        {phases[report.phase] ?? report.phase}
      </span>
      <span>
        成功 {count(report.succeeded)} · 最终失败 {count(report.failed)}
      </span>
      <span>
        开始 <Timestamp value={report.startedAt} />
      </span>
      <span>历时 {duration(report.elapsedMs)}</span>
    </>
  );
}

function Attempts({ stock }: { stock: Stock }) {
  return (
    <div className="collection-attempts">
      <p>
        最近 {stock.attempts.length} 次执行，共 {stock.attemptCount} 次。时间为北京时间。
      </p>
      <table className="collection-table">
        <caption>{stock.symbol} 的采集尝试</caption>
        <thead>
          <tr>
            {["接口 / 批次", "账号别名", "开始", "结束", "单次耗时", "结果", "Trace ID"].map((col) => (
              <th key={col} scope="col">
                {col}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {stock.attempts.map((a, i) => (
            <tr key={[a.startedAt, a.api, a.round, i].join("|")}>
              <th scope="row">
                {a.api}
                <small>{[a.round, a.slot].filter(Boolean).join(" · ")}</small>
                {(a.api === "rt_min" || a.round === "history") && <small>批次共享耗时</small>}
              </th>
              <td>{a.accountAlias ?? "—"}</td>
              <td>
                <Timestamp value={a.startedAt} />
              </td>
              <td>
                <Timestamp value={a.finishedAt} />
              </td>
              <td>{duration(a.elapsedMs)}</td>
              <td>{attemptOutcome(a)}</td>
              <td>
                <code className="collection-trace">{a.traceId ?? "—"}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function StockProgress({ report }: { report: CollectionGroup }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const minute = report.dataset === "minute";
  return (
    <>
      <p className="collection-note">
        {feedStates[report.feedState] ?? report.feedState} · {phases[report.phase] ?? report.phase} · 来源{" "}
        {report.source} · 采样于 <Timestamp value={report.asOf} />
        （北京时间）
      </p>
      <p className="collection-note">
        全组已结束 {units(finished(report), report.expected)} {minute ? "股分钟" : "只"}
        {" · "}开始 <Timestamp value={report.startedAt} /> · 结束 <Timestamp value={report.finishedAt} /> ·
        历时 {duration(report.elapsedMs)}
      </p>
      {minute && report.pollingPlan && <MinutePollingPlan plan={report.pollingPlan} />}
      <section className="collection-table-scroll" aria-label={`${labels[report.dataset]}逐股采集明细`}>
        <table className="collection-table collection-stocks">
          <caption>
            {minute
              ? "到期分钟按股票计数，执行详情可查看关联批次。"
              : "库存包含历史入库；当日成功数以当天的采集回执核验。"}
          </caption>
          <thead>
            <tr>
              {[
                "股票",
                "采集结果",
                minute ? "实收 / 到期" : "已结束 / 应采",
                "成功",
                "最终失败",
                "已入库",
                "执行开始",
                "结束",
                "历时",
                "执行详情",
              ].map((col) => (
                <th scope="col" key={col}>
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {report.rows.map((row) => {
              const opened = expanded === row.symbol;
              const detailsId = `collection-attempts-${row.symbol}`;
              const reason =
                row.reason && (collectionReasons[row.reason] ?? collectionStates[row.reason] ?? row.reason);
              const status = collectionStates[row.state] ?? row.state;
              return (
                <Fragment key={row.symbol}>
                  <tr>
                    <th scope="row">
                      <a href={`#view=monitor&symbol=${encodeURIComponent(row.symbol)}`}>{row.symbol}</a>
                    </th>
                    <td className={row.failed || row.state === "missing" ? "collection-problem" : undefined}>
                      {status}
                      {reason && reason !== status && <small>{reason}</small>}
                    </td>
                    <td>
                      {units(minute ? row.succeeded : finished(row), row.expected)}
                      {minute && (
                        <>
                          <small>最新已收 {row.latestMinute ?? "—"}</small>
                          <small>首个缺口 {row.firstMissingMinute ?? "—"}</small>
                        </>
                      )}
                    </td>
                    <td>{count(row.succeeded)}</td>
                    <td>{count(row.failed)}</td>
                    <td>{count(row.stored)}</td>
                    <td>
                      <Timestamp value={row.startedAt} />
                    </td>
                    <td>
                      <Timestamp value={row.finishedAt} />
                    </td>
                    <td>{duration(row.elapsedMs)}</td>
                    <td>
                      {row.attempts.length ? (
                        <button
                          type="button"
                          className="plain-button"
                          aria-expanded={opened}
                          aria-controls={opened ? detailsId : undefined}
                          aria-label={`${row.symbol} 的 ${row.attemptCount} 次执行`}
                          onClick={() => setExpanded(opened ? null : row.symbol)}
                        >
                          {row.attemptCount} 次执行
                        </button>
                      ) : row.attemptCount ? (
                        `${row.attemptCount} 次`
                      ) : (
                        "暂无执行"
                      )}
                    </td>
                  </tr>
                  {opened && (
                    <tr>
                      <td colSpan={10} id={detailsId}>
                        <Attempts stock={row} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </section>
      {!report.rows.length && <p className="muted">当前日期和查询范围内没有匹配的股票。</p>}
    </>
  );
}

export function CollectionProgressMonitor({ hash }: { hash: string }) {
  const today = shanghaiToday();
  const filter = collectionFilter(hash, today);
  const defaults = { hash, date: filter.date, draft: filter.symbol, offset: 0 };
  const [edits, setEdits] = useState(defaults);
  const form = edits.hash === hash ? edits : defaults;
  const selection = { ...filter, date: form.date, offset: form.offset };
  const snapshots = {
    daily: useCollectionGroup("daily", selection, today),
    adj_factor: useCollectionGroup("adj_factor", selection, today),
    suspend_d: useCollectionGroup("suspend_d", selection, today),
    minute: useCollectionGroup("minute", selection, today),
  };
  const active = snapshots[selection.dataset];
  const validDate = Boolean(selection.date) && selection.date <= today;
  const data = active.data;
  function change(patch: Partial<Selection>) {
    if (patch.offset !== undefined) {
      setEdits({ ...form, offset: patch.offset });
      return;
    }
    const next = { ...selection, ...patch };
    if (!next.date || next.date > today) {
      setEdits({ ...form, date: next.date, offset: 0 });
      return;
    }
    setEdits({ ...form, date: next.date, draft: next.symbol, offset: 0 });
    window.location.hash = collectionHref(next);
  }
  return (
    <section className="paper monitor-panel collection-progress" aria-labelledby="progress-heading">
      <div className="collection-toolbar">
        <h2 id="progress-heading">行情采集监控</h2>
        <label>
          交易日期{" "}
          <input
            type="date"
            max={today}
            value={selection.date}
            onChange={(event) => change({ date: event.target.value })}
          />
        </label>
        <button
          type="button"
          className="plain-button"
          disabled={!validDate}
          onClick={() => {
            for (const key of datasets) snapshots[key].refresh();
          }}
        >
          刷新采集状态
        </button>
        {selection.date === today && <small className="muted">每 30 秒刷新</small>}
      </div>
      {!validDate ? (
        <p role="status">请选择今天或更早的日期。</p>
      ) : (
        <>
          <fieldset className="collection-cards" aria-label="选择采集组">
            {datasets.map((group) => {
              const item = snapshots[group];
              return (
                <button
                  key={group}
                  type="button"
                  className="collection-card"
                  aria-pressed={selection.dataset === group}
                  aria-controls="stock-collection-detail"
                  aria-label={`查看${labels[group]}采集明细`}
                  onClick={() => change({ dataset: group })}
                >
                  <strong>{labels[group]}</strong>
                  {item.data && <GroupProgress report={item.data} />}
                  {item.error && (
                    <span className="collection-problem">读取失败{item.data && " · 显示上次采样"}</span>
                  )}
                  {!item.data && !item.error && <span>正在读取…</span>}
                </button>
              );
            })}
          </fieldset>
          <div id="stock-collection-detail">
            {selection.dataset === "minute" && (
              <MinuteReceiptPanel
                key={selection.date + selection.symbol}
                date={selection.date}
                today={today}
                selectedSymbol={selection.symbol}
              />
            )}
            <form
              className="collection-toolbar"
              onSubmit={(event) => {
                event.preventDefault();
                change({ symbol: form.draft.trim().toUpperCase() });
              }}
            >
              <h3>{labels[selection.dataset]} · 逐股明细</h3>
              <label>
                股票代码{" "}
                <input
                  type="search"
                  placeholder="如 601398 或 601398.SH"
                  value={form.draft}
                  pattern="[0-9]{1,6}|[0-9]{6}\.(SH|SZ|BJ|sh|sz|bj)"
                  title="输入 1–6 位代码前缀或完整股票代码"
                  maxLength={9}
                  onChange={(event) => setEdits({ ...form, draft: event.target.value.toUpperCase() })}
                />
              </label>
              <label>
                采集结果{" "}
                <select
                  value={filter.result}
                  onChange={(event) => change({ result: event.target.value as CollectionResult })}
                >
                  {Object.entries(collectionResults).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit" className="plain-button">
                查询
              </button>
              {selection.symbol && (
                <button
                  type="button"
                  className="plain-button"
                  onClick={() => {
                    change({ symbol: "" });
                  }}
                >
                  清除代码
                </button>
              )}
            </form>
            {active.error && (
              <p role="alert" className="error-note">
                无法读取{labels[selection.dataset]}采集状态。{active.error}
                {data && "。以下保留上次采样。"}
              </p>
            )}
            {!data && !active.error && <p role="status">正在读取逐股采集状态…</p>}
            {data && (
              <>
                <StockProgress key={progressPath(selection.dataset, selection)} report={data} />
                <div className="collection-pagination">
                  <span>
                    {selection.symbol && `代码 ${selection.symbol} · `}共 {count(data.matchedSymbols)} 只
                    {data.rows.length > 0 &&
                      " · 第 " +
                        count(selection.offset + 1) +
                        "–" +
                        count(selection.offset + data.rows.length) +
                        " 只"}
                  </span>
                  <button
                    type="button"
                    className="plain-button"
                    disabled={selection.offset === 0}
                    onClick={() => change({ offset: Math.max(0, selection.offset - pageSize) })}
                  >
                    上一页
                  </button>
                  <button
                    type="button"
                    className="plain-button"
                    disabled={selection.offset + pageSize >= data.matchedSymbols}
                    onClick={() => change({ offset: selection.offset + pageSize })}
                  >
                    下一页
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}

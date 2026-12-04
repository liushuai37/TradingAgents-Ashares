import { useEffect, useId, useState } from "react";
import { request } from "./task-data";
import "./dataset-results.css";
import "./rotation.css";

const statusLabels = {
  due: "首次到期",
  overdue: "此前已到期",
  upcoming: "尚未到期",
  in_rank: "当前在榜",
  insufficient: "样本不足",
  unavailable: "数据不足",
};
type Industry = {
  code: string;
  name: string;
  status: keyof typeof statusLabels;
  samples: number;
  meanCycle: number | null;
  meanOff: number | null;
  lastEntry: string | null;
  lastExit: string | null;
  elapsedNext: number | null;
  offSessions: number | null;
  threshold: number | null;
  remainingSessions: number | null;
};
export type WatchReport = {
  asOf: string;
  nextSession: string;
  windowStart: string;
  topN: number;
  minSamples: number;
  completeSessions: number;
  totalSessions: number;
  industries: Industry[];
  previousReview?: {
    session: string;
    entries: { code: string; name: string; trigger: "due" | "overdue"; returned: boolean }[];
  } | null;
};
type WatchResponse = {
  state: "pending" | "ready" | "stale" | "unavailable";
  refreshing: boolean;
  message: string;
  report: WatchReport | null;
};
const endpoint = "/api/data/ashares/rotation-watch";
const days = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

function WatchTable({ rows, caption }: { rows: Industry[]; caption: string }) {
  const id = useId();
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the named overflow region supports keyboard scrolling.
    <section tabIndex={0} aria-labelledby={id} className="dq-table-scroll">
      <table>
        <caption id={id}>{caption}</caption>
        <thead>
          <tr>
            {["行业", "状态", "平均回榜间隔", "至目标日间隔", "完整样本", "最近入榜", "最近离榜"].map(
              (label) => (
                <th key={label} scope="col">
                  {label}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.code}>
              <th scope="row">
                {row.name}
                <small>{row.code}</small>
              </th>
              <td>
                {statusLabels[row.status]}
                {row.remainingSessions !== null && row.remainingSessions < 0 && (
                  <small>超当前阈值 {-row.remainingSessions} 天</small>
                )}
                {row.remainingSessions !== null && row.remainingSessions > 0 && (
                  <small>距当前阈值 {row.remainingSessions} 天</small>
                )}
              </td>
              <td data-numeric>
                {row.meanCycle === null ? "—" : days.format(row.meanCycle)}
                {row.meanOff != null && <small>历史平均榜外 {days.format(row.meanOff)} 天</small>}
                {row.threshold !== null && <small>提醒阈值 {row.threshold} 天</small>}
              </td>
              <td data-numeric>
                {row.elapsedNext ?? "—"}
                {row.offSessions != null && <small>截至收盘已离榜 {row.offSessions} 天</small>}
              </td>
              <td data-numeric>{row.samples}</td>
              <td>{row.lastEntry ?? "—"}</td>
              <td>{row.lastExit ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function WatchResults({ report, historical }: { report: WatchReport; historical: boolean }) {
  const due = report.industries.filter((row) => row.status === "due");
  const overdue = report.industries.filter((row) => row.status === "overdue");
  const others = report.industries.filter((row) => row.status !== "due" && row.status !== "overdue");
  const review = report.previousReview;
  const priorDue = review?.entries.filter((row) => row.trigger === "due") ?? [];
  const contents = (
    <>
      <p className="watch-summary">
        <time dateTime={report.nextSession}>{report.nextSession}</time> · 首次到期{" "}
        <strong>{due.length}</strong> 个 · 此前已到期 <strong>{overdue.length}</strong> 个
      </p>
      <p className="watch-meta">
        行情截至 {report.asOf} · 统计自 {report.windowStart} · 排名完整的交易日 {report.completeSessions} /{" "}
        {report.totalSessions}
      </p>
      {due.length > 0 ? (
        <WatchTable rows={due} caption="本次首次达到或越过回榜阈值的行业（交易日）" />
      ) : (
        <p className="watch-empty">
          {report.industries.some((row) => ["overdue", "upcoming", "in_rank"].includes(row.status))
            ? "目标交易日，可核实的行业中没有首次到期的行业。"
            : "可用数据不足，无法判断是否有行业首次到期。"}
        </p>
      )}
      {overdue.length > 0 && (
        <details className="comparison-details">
          <summary>此前已到期的行业（{overdue.length}）</summary>
          <WatchTable rows={overdue} caption="此前已到期且仍在榜外的行业（交易日）" />
        </details>
      )}
      {others.length > 0 && (
        <details className="comparison-details">
          <summary>其他行业（{others.length}）</summary>
          <WatchTable rows={others} caption="尚未到期、在榜或数据不足的行业（交易日）" />
        </details>
      )}
      {review && review.entries.length > 0 && (
        <details className="comparison-details">
          <summary>
            {review.session} 盘后核对 · 首次到期 {priorDue.length} 个，实际回榜{" "}
            {priorDue.filter((row) => row.returned).length} 个
          </summary>
          <ul className="watch-review">
            {review.entries.map((row) => (
              <li key={row.code}>
                {row.name} · {statusLabels[row.trigger]} · {row.returned ? "已回榜" : "未回榜"}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="watch-meta">
        按日涨跌幅取前 {report.topN} 名。两次独立入榜之间计一个回榜间隔，连续在榜只计一次。 至少有{" "}
        {report.minSamples}{" "}
        个完整间隔后，行业在榜外且达到或越过当前平均值向上取整的阈值时提示，同一轮持续榜外只提示一次。
      </p>
    </>
  );
  return historical ? (
    <details className="comparison-details">
      <summary>查看历史快照（当时的目标交易日 {report.nextSession}）</summary>
      {contents}
    </details>
  ) : (
    contents
  );
}

export function RotationWatch() {
  const [response, setResponse] = useState<WatchResponse | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [requesting, setRequesting] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(manual: boolean) {
      setRequesting(manual);
      try {
        const result = await request<WatchResponse>(manual ? `${endpoint}/refresh` : endpoint, {
          method: manual ? "POST" : "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setResponse(result);
        setError("");
        const preparing = result.refreshing || (result.state === "pending" && !result.message);
        timer = setTimeout(() => void load(false), preparing ? 4000 : 60000);
      } catch (reason) {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : "读取失败");
        setResponse(null);
        timer = setTimeout(() => void load(false), 60000);
      } finally {
        if (!controller.signal.aborted) setRequesting(false);
      }
    }
    void load(refresh > 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [refresh]);
  const historical = response?.state !== "ready";
  const busy = requesting || !!response?.refreshing;
  let notice = response?.message || "";
  if (error) notice = `回榜提醒暂不可用。请求失败：${error}`;
  else if (!response) notice = "正在读取已保存的提醒…";
  else if (response.state === "stale") notice = `当前提醒尚未更新。 ${notice}`;
  else if (response.state === "unavailable") notice = `当前提醒暂不可用。 ${notice}`;
  else if (response.state === "pending" && !notice) notice = "提醒正在准备中，完成后会自动显示。";
  return (
    <section className="paper comparison-output rotation-watch">
      <header className="comparison-heading">
        <div>
          <h2>下个交易日回榜提醒</h2>
          <p>Tushare Pro · 申万一级行业 · 近一年</p>
        </div>
        <button
          type="button"
          className="plain-button"
          disabled={busy}
          onClick={() => setRefresh((value) => value + 1)}
        >
          {busy ? "正在更新…" : "更新提醒"}
        </button>
      </header>
      <p className="watch-meta">服务在北京时间 18:45 起计算提醒，开盘前启动可补算。</p>
      <p role="status" className={historical ? "watch-notice" : "watch-meta"}>
        {notice}
      </p>
      {response?.report && <WatchResults report={response.report} historical={historical} />}
    </section>
  );
}

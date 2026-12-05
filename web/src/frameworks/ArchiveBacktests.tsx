import { useEffect, useRef, useState, type FormEvent } from "react";
import { request } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import "./backtests.css";

const api = "/api/research/backtests";
type Archive = {
  runId: string;
  symbol: string;
  from: string;
  to: string;
  retrievedAt: string;
  snapshotId: string;
};
type Observation = {
  id: string;
  direction: string;
  observationDate: string;
  end: string;
  status: "observed" | "pending" | "missing";
  outcomeDate: string | null;
  rawReturnPct: number | null;
  adjustedReturnPct: number | null;
};
type Result = {
  resultId: string;
  runId: string;
  symbol: string;
  from: string;
  to: string;
  observedThrough: string;
  horizon: number;
  t0: string;
  ruleVersion: string;
  dataVersion: string;
  retrievedAt: string;
  version: string;
  counts: Record<Observation["status"], number>;
  meanAdjustedReturnPct: number | null;
  signals: Observation[];
  audit: { date: string; inputBars: number; confirmedStrokes: number; digest: string }[];
};
const fmt = (n: number | null) => (n === null ? "—" : n.toFixed(2) + "%");
const status = { observed: "已到期", pending: "未到期", missing: "缺少端点行情" };
const link = (id: string) =>
  "#" + new URLSearchParams({ view: "frameworks", section: "backtests", result: id });

export function BacktestResult({ result: r }: { result: Result }) {
  const [page, setPage] = useState(0);
  const size = 20;
  return (
    <section className="paper monitor-panel archive-study">
      <h2>{r.symbol} · 已确认笔的后续表现</h2>
      <p>
        {r.from} 至 {r.to} · 验证至 {r.observedThrough} · 确认日后 {r.horizon} 个交易日
      </p>
      <dl className="review-metrics">
        <div>
          <dt>有效观察</dt>
          <dd>{r.counts.observed}</dd>
        </div>
        <div>
          <dt>未到期</dt>
          <dd>{r.counts.pending}</dd>
        </div>
        <div>
          <dt>缺少端点行情</dt>
          <dd>{r.counts.missing}</dd>
        </div>
        <div>
          <dt>平均复权区间涨跌</dt>
          <dd>{fmt(r.meanAdjustedReturnPct)}</dd>
        </div>
      </dl>
      <p>
        从归档逐日重建首次确认的笔，按确认当日收盘到观察期末收盘计算涨跌。各笔的观察窗口可以重叠。计算使用后来取得的冻结历史行情。
      </p>
      <details>
        <summary>数据版本与逐日复算核对</summary>
        <p>
          T0 {r.t0} · {r.ruleVersion} · {r.version}
        </p>
        <p>
          原始行情取得于 <time>{r.retrievedAt}</time>，版本 <code>{r.dataVersion}</code>
        </p>
        <ul>
          {r.audit.map((a) => (
            <li key={a.date}>
              {a.date} · 使用截至当日的 {a.inputBars} 根 K 线独立复算，核对 {a.confirmedStrokes}{" "}
              笔已确认结构。<code>{a.digest}</code>
            </li>
          ))}
        </ul>
      </details>
      {r.signals.length > 0 ? (
        <div className="archive-study-table">
          <table>
            <caption>逐笔观察</caption>
            <thead>
              <tr>
                {["首次观察到确认", "笔方向", "笔结束日", "观察期末", "未复权涨跌", "复权涨跌", "状态"].map(
                  (k) => (
                    <th key={k} scope="col">
                      {k}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {r.signals.slice(page * size, (page + 1) * size).map((s) => (
                <tr key={s.id + s.observationDate}>
                  <td>{s.observationDate}</td>
                  <td>{s.direction === "up" ? "向上" : s.direction === "down" ? "向下" : s.direction}</td>
                  <td>{s.end}</td>
                  <td>{s.outcomeDate ?? "—"}</td>
                  <td>{fmt(s.rawReturnPct)}</td>
                  <td>{fmt(s.adjustedReturnPct)}</td>
                  <td>{status[s.status]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>该区间没有新确认的笔。</p>
      )}
      {r.signals.length > size && (
        <nav aria-label="逐笔结果分页">
          <button disabled={!page} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          <span>
            第 {page + 1} / {Math.ceil(r.signals.length / size)} 页
          </span>
          <button disabled={(page + 1) * size >= r.signals.length} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </nav>
      )}
      <p>
        <a href={link(r.resultId)}>此检验的固定链接</a>
      </p>
    </section>
  );
}

function ArchiveForm({ source }: { source: Archive }) {
  const to = source.to;
  const prior = new Date(to + "T00:00:00Z");
  prior.setUTCFullYear(prior.getUTCFullYear() - 1);
  const [from, setFrom] = useState([prior.toISOString().slice(0, 10), source.from].sort()[1]!);
  const [last, setLast] = useState(to),
    [through, setThrough] = useState(to),
    [horizon, setHorizon] = useState(5);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try {
      const r = await request<Result>(api, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runId: source.runId,
          fromDate: from,
          toDate: last,
          observedThrough: through,
          horizon,
        }),
      });
      if (!controller.signal.aborted) window.location.hash = link(r.resultId);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "历史检验失败。");
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="archive-study-form">
      <label>
        信号开始日
        <input
          type="date"
          value={from}
          min={source.from}
          max={last}
          required
          onChange={(e) => setFrom(e.target.value)}
        />
      </label>
      <label>
        信号结束日
        <input
          type="date"
          value={last}
          min={from}
          max={through}
          required
          onChange={(e) => setLast(e.target.value)}
        />
      </label>
      <label>
        验证截止日
        <input
          type="date"
          value={through}
          min={last}
          max={to}
          required
          onChange={(e) => setThrough(e.target.value)}
        />
      </label>
      <label>
        观察期
        <select value={horizon} onChange={(e) => setHorizon(Number(e.target.value))}>
          {[1, 5, 20].map((n) => (
            <option key={n} value={n}>
              {n} 个交易日
            </option>
          ))}
        </select>
      </label>
      <button className="primary" disabled={busy}>
        {busy ? "正在按日复算…" : "运行历史检验"}
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export default function ArchiveBacktests() {
  const sources = useMonitorSnapshot<{ archives: Archive[] }>(api + "/archives", false);
  const [selected, setSelected] = useState("");
  const id = new URLSearchParams(window.location.hash.slice(1)).get("result");
  const output = useMonitorSnapshot<Result>(id ? api + "/" + encodeURIComponent(id) : null, false);
  const archives = sources.data?.archives ?? [];
  const source = archives.find((a) => a.runId === selected) ?? archives[0];
  return (
    <>
      <section className="paper monitor-panel archive-study">
        <h2>归档行情历史检验</h2>
        {sources.error && (
          <p role="alert">
            {sources.error} <button onClick={sources.refresh}>重新读取</button>
          </p>
        )}
        {!sources.data && !sources.error && <p role="status">正在读取可复算的实验…</p>}
        {sources.data && !source && <p>尚无同时留存原始日线与逐日结构的实验。</p>}
        {source && (
          <>
            <label>
              实验归档
              <select value={source.runId} onChange={(e) => setSelected(e.target.value)}>
                {archives.map((a) => (
                  <option key={a.runId} value={a.runId}>
                    {a.symbol} · {a.from} — {a.to} · {a.runId.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
            <ArchiveForm key={source.runId} source={source} />
          </>
        )}
      </section>
      {id && output.error && (
        <p role="alert">
          {output.error} <button onClick={output.refresh}>重新读取检验</button>
        </p>
      )}
      {id && !output.data && !output.error && <p role="status">正在读取已保存的检验…</p>}
      {output.data && output.data.resultId === id && <BacktestResult key={id} result={output.data} />}
    </>
  );
}

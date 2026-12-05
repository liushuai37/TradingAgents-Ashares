import { useEffect, useRef, useState } from "react";
import { minuteHref, type RecoveryLink } from "./minute-route";
import { momentText } from "../cockpit/cockpit-data";
import { request } from "../task-data";
import { useMonitorSnapshot } from "../useMonitorSnapshot";

const stateNames = { ready: "已就绪", partial: "部分覆盖", empty: "已取得空包" } as const;
const structures: Record<string, string> = {
  merged: "合并 K 线",
  fractals: "分型",
  strokes: "笔",
  segments: "线段",
  centers: "线段级中枢",
  moves: "线段级走势",
  strokeCenters: "笔级中枢",
  strokeMoves: "笔级走势",
};
const statuses: Record<string, string> = {
  confirmed: "已确认",
  forming: "形成中",
  unresolved: "待裁决",
  candidate: "候选",
  interrupted: "已中断",
};
type Version = {
  stateId: string;
  ruleVersion: string;
  dataVersion: string;
  packetVersion: number;
  packetDigest: string;
  packetState: keyof typeof stateNames;
  barCount: number;
  acquiredAt: string;
  consumedAt: string;
  expiresAt: string;
  packetExpired: boolean;
};
type ObjectRow = {
  id: string;
  start?: string;
  end?: string;
  status?: string;
  direction?: string;
  confirmed_at?: string | null;
};
export type RecoveryState = Version & {
  evidenceKind: "historical-recovery";
  stateId: string;
  symbol: string;
  tradeDate: string;
  frameworkId: string;
  samplingPeriod: string;
  ruleVersion: string;
  source: string;
  availableAt: string;
  minuteLabel: "start" | "end";
  coverage: { status: string };
  counts: Record<string, number>;
  sourceMinutes: {
    minuteEndAt: string;
    source: string;
    high: number | string;
    low: number | string;
    bar?: { open?: number | string; close?: number | string };
  }[];
  continuity: { from: string; to: string; bars: number }[];
  lastMinuteEndAt: string | null;
  internalMissingSlotCount: number | null;
  layers: Record<string, ObjectRow[]>;
  through: string | null;
};
function ObjectList({ name, rows }: { name: string; rows: ObjectRow[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {name} · {rows.length}
      </summary>
      {open && (
        <div className="collection-table-scroll">
          <table className="collection-table">
            <thead>
              <tr>
                <th>对象</th>
                <th>起点与终点</th>
                <th>状态</th>
                <th>确认时间</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <th scope="row">{row.id}</th>
                  <td>
                    {momentText(row.start)} 至 {momentText(row.end)}
                  </td>
                  <td>{statuses[row.status ?? ""] ?? row.status ?? "—"}</td>
                  <td>{momentText(row.confirmed_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}
export function RecoveryFacts({ state }: { state: RecoveryState }) {
  const [showBars, setShowBars] = useState(false);
  return (
    <div className="framework-details">
      <h4>
        {state.symbol} · {state.tradeDate} · 历史补数
      </h4>
      <p>
        补数包{stateNames[state.packetState]} · 本次观察 {state.barCount} 根 · 末根结束于{" "}
        {momentText(state.lastMinuteEndAt)}（上海时间）
      </p>
      <p>
        来源 {state.source} · 原始分钟标签为{state.minuteLabel === "start" ? "区间起点" : "区间终点"}
      </p>
      <p>
        上游取得 {momentText(state.acquiredAt)} · 补数包可见 {momentText(state.availableAt)} · 研究侧实际留存{" "}
        {momentText(state.consumedAt)}
      </p>
      <p>
        连续 {state.continuity.length} 段 · 首末观测间缺 {state.internalMissingSlotCount ?? "待核"} 个交易分钟
        · 计算规则 {state.ruleVersion}
      </p>
      <details>
        <summary>追溯补数包版本 {state.packetVersion}</summary>
        <p>
          数据版本 <code>{state.dataVersion}</code>
        </p>
        <p>
          包摘要 <code>{state.packetDigest}</code>
        </p>
        <p>
          研究状态 <code>{state.stateId}</code>
        </p>
        <p>
          源端包到期 {momentText(state.expiresAt)}
          {state.packetExpired ? " · 已到期" : ""}
        </p>
      </details>
      {state.continuity.length > 0 && (
        <details>
          <summary>查看连续交易时段</summary>
          <ul>
            {state.continuity.map((s) => (
              <li key={s.from}>
                {momentText(s.from)} 至 {momentText(s.to)} · {s.bars} 根
              </li>
            ))}
          </ul>
        </details>
      )}
      <dl className="framework-facts">
        {Object.entries(state.counts).map(([k, n]) => (
          <div key={k}>
            <dt>{structures[k] ?? k}</dt>
            <dd>{n}</dd>
          </div>
        ))}
      </dl>
      {Object.entries(state.layers)
        .filter(([, rows]) => rows.length > 0)
        .map(([k, rows]) => (
          <ObjectList key={k} name={structures[k] ?? k} rows={rows} />
        ))}
      {!!state.sourceMinutes.length && (
        <details onToggle={(e) => setShowBars(e.currentTarget.open)}>
          <summary>逐分钟历史行情</summary>
          {showBars && (
            <div className="collection-table-scroll">
              <table className="collection-table">
                <thead>
                  <tr>
                    <th>分钟结束时间（上海）</th>
                    <th>开盘</th>
                    <th>最高</th>
                    <th>最低</th>
                    <th>收盘</th>
                    <th>来源</th>
                  </tr>
                </thead>
                <tbody>
                  {state.sourceMinutes.map((b) => (
                    <tr key={b.minuteEndAt}>
                      <th scope="row">{momentText(b.minuteEndAt)}</th>
                      <td>{b.bar?.open ?? "—"}</td>
                      <td>{b.high}</td>
                      <td>{b.low}</td>
                      <td>{b.bar?.close ?? "—"}</td>
                      <td>{b.source}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </details>
      )}
    </div>
  );
}
export function MinuteRecovery({
  symbol,
  day,
  initial,
}: {
  symbol: string;
  day: string;
  initial?: RecoveryLink;
}) {
  const [open, setOpen] = useState(Boolean(initial));
  const [selectedId, setSelectedId] = useState(initial?.state);
  const [through, setThrough] = useState(initial?.through ?? "");
  const [timeDraft, setTimeDraft] = useState(initial?.through ?? "");
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (initial) panel.current?.scrollIntoView({ block: "start" });
  }, [initial?.day]);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const path =
    "/api/research/minutes/" + encodeURIComponent(symbol) + "/" + encodeURIComponent(day) + "/recovery";
  const catalog = useMonitorSnapshot<{ versions: Version[] }>(open ? path + "/versions" : null, false);
  const version = selectedId
    ? catalog.data?.versions.find((v) => v.stateId === selectedId)
    : catalog.data?.versions[0];
  const params = version
    ? new URLSearchParams({ dataVersion: version.dataVersion, ruleVersion: version.ruleVersion })
    : null;
  if (params && through) params.set("through", day + "T" + through + ":00+08:00");
  const detail = useMonitorSnapshot<RecoveryState>(open && params ? path + "?" + params : null, false);
  async function sync() {
    setBusy(true);
    setIssue("");
    try {
      const state = await request<RecoveryState>(path + "/sync", { method: "POST" });
      if (state.symbol !== symbol || state.tradeDate !== day || state.evidenceKind !== "historical-recovery")
        throw new Error("补数响应的证券、日期或来源与当前选择不符。");
      setSelectedId(state.stateId);
      setThrough("");
      setTimeDraft("");
      catalog.refresh();
      detail.refresh();
    } catch (e) {
      setIssue(e instanceof Error ? e.message : "获取历史补数包失败。");
    } finally {
      setBusy(false);
    }
  }
  const s = detail.data;
  return (
    <details
      ref={panel}
      open={open}
      className="framework-details"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>历史分钟补数</summary>
      {open && (
        <>
          <p>按交易日读取共享服务的历史补数包。行情在实际取得后才可作为证据，原始取得时间和版本随包留存。</p>
          <div className="framework-filter">
            <button type="button" onClick={() => void sync()} disabled={busy}>
              {busy ? "正在获取历史补数包…" : "同步并留存历史补数包"}
            </button>
            <button type="button" onClick={catalog.refresh}>
              刷新留存目录
            </button>
          </div>
          {issue && <p role="alert">{issue}</p>}
          {catalog.error && <p role="alert">{catalog.error}</p>}
          {!catalog.data && !catalog.error && <p role="status">正在查询本地补数包…</p>}
          {catalog.data && !catalog.data.versions.length && !busy && !selectedId && (
            <p>本地尚未留存该股票当日的历史补数包。</p>
          )}
          {catalog.data && selectedId && !version && !catalog.loading && (
            <p role="alert">留存目录没有此链接指定的版本。</p>
          )}
          {!!catalog.data?.versions.length && (
            <div className="framework-filter">
              <label>
                历史补数版本{" "}
                <select
                  value={version?.stateId ?? ""}
                  onChange={(e) => {
                    setSelectedId(e.target.value);
                    setThrough("");
                    setTimeDraft("");
                  }}
                >
                  {!version && <option value="">选择一个留存版本</option>}
                  {catalog.data.versions.map((v) => (
                    <option key={v.stateId} value={v.stateId}>
                      版本 {v.packetVersion} · {v.ruleVersion} · {momentText(v.consumedAt)} · {v.barCount} 根
                    </option>
                  ))}
                </select>
              </label>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setThrough(timeDraft);
                }}
              >
                <label>
                  回放至（上海时间）{" "}
                  <input
                    type="time"
                    min="09:31"
                    max="15:00"
                    value={timeDraft}
                    onChange={(e) => setTimeDraft(e.target.value)}
                  />
                </label>{" "}
                <button type="submit">回放该版本</button>
                {through && (
                  <button
                    type="button"
                    onClick={() => {
                      setTimeDraft("");
                      setThrough("");
                    }}
                  >
                    查看完整交易日
                  </button>
                )}
              </form>
            </div>
          )}
          {detail.error && (
            <p role="alert">
              {detail.error}{" "}
              <button type="button" onClick={detail.refresh}>
                重读此版本
              </button>
            </p>
          )}
          {version && !s && !detail.error && <p role="status">正在读取历史分钟结构…</p>}
          {s && version && !detail.error && (
            <p>
              <a className="text-action" href={minuteHref(symbol, { day, state: version.stateId, through })}>
                此版本的回放链接
              </a>
            </p>
          )}
          {s &&
            (s.evidenceKind === "historical-recovery" &&
            s.symbol === symbol &&
            s.tradeDate === day &&
            s.dataVersion === version?.dataVersion &&
            s.ruleVersion === version?.ruleVersion &&
            (through
              ? !!s.through && Date.parse(s.through) === Date.parse(day + "T" + through + ":00+08:00")
              : s.stateId === version?.stateId) ? (
              <RecoveryFacts key={s.stateId} state={s} />
            ) : (
              <p role="alert">返回的证券、日期或版本与所选历史包不符。</p>
            ))}
        </>
      )}
    </details>
  );
}

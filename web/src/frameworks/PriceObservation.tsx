import { useState } from "react";
import { useMonitorSnapshot } from "../useMonitorSnapshot";

import { priceFrameworkId } from "./framework-route";
export type PriceIdentity = {
  stateId: string;
  symbol: string;
  asOf: string;
  dataVersion: string;
  ruleVersion: string;
};
type Point = { date: string; close: number | string };
export type PriceSnapshot = PriceIdentity & {
  frameworkId: string;
  summary: {
    counts: { bars: number };
    observations: number;
    missingCloses: number;
    first: Point | null;
    last: Point | null;
    changePct: number | null;
    priceBasis: string;
    currency: string;
    complete: boolean;
    priceSource: string;
    methodId: string;
    methodVersion: string;
    suspendedSessions: string[];
    missingSessions: string[];
    windowStart: string;
    windowEnd: string;
  };
  snapshot: {
    rows: { date: string; close: number | string | null; status: "observed" | "missing" | "suspended" }[];
  };
};
export function PriceFacts({ value: v }: { value: PriceSnapshot }) {
  const s = v.summary,
    rows = v.snapshot.rows;
  return (
    <div className="framework-details">
      <h4>
        {v.symbol} · 截至 {v.asOf}
      </h4>
      <p>
        {s.windowStart} 至 {s.windowEnd} · {s.observations} 次观察 ·{" "}
        {s.complete ? "窗口覆盖完整" : "窗口覆盖不完整"}
      </p>
      <dl className="framework-facts">
        <div>
          <dt>可用收盘价</dt>
          <dd>{s.counts.bars} 根</dd>
        </div>
        <div>
          <dt>窗口涨跌幅</dt>
          <dd>
            {s.changePct == null
              ? "数据不足"
              : new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 }).format(s.changePct) + "%"}
          </dd>
        </div>
        <div>
          <dt>停牌 / 缺行情</dt>
          <dd>
            {s.suspendedSessions.length} / {s.missingSessions.length} 个开市日
          </dd>
        </div>
        <div>
          <dt>价格口径</dt>
          <dd>
            {s.priceBasis === "unadjusted" ? "未复权" : s.priceBasis} · {s.currency}
          </dd>
        </div>
      </dl>
      <div className="collection-table-scroll">
        <table className="collection-table">
          <caption>七个自然日窗口内的开市日收盘证据</caption>
          <thead>
            <tr>
              <th>交易日</th>
              <th>状态</th>
              <th>收盘价（元）</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.date}>
                <td>{r.date}</td>
                <td>{{ observed: "已观察", missing: "缺行情", suspended: "停牌" }[r.status]}</td>
                <td>{r.close ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && <p>观察窗口内没有逐日记录。</p>}
      <details>
        <summary>行情来源与方法版本</summary>
        <p>
          {s.priceSource} · {s.methodId} · {s.methodVersion}
        </p>
        <p>
          规则版本 {v.ruleVersion} · 数据版本 <code>{v.dataVersion}</code>
        </p>
      </details>
    </div>
  );
}
export function ReadPriceObservation({ path, identity }: { path: string; identity: PriceIdentity }) {
  const read = useMonitorSnapshot<PriceSnapshot>(path, false);
  if (read.error)
    return (
      <p role="alert">
        {read.error} <button onClick={read.refresh}>重试读取行情证据</button>
      </p>
    );
  const v = read.data;
  if (!v) return <p role="status">正在读取日线行情证据…</p>;
  if (
    v.frameworkId !== priceFrameworkId ||
    Object.entries(identity).some(([k, val]) => v[k as keyof PriceIdentity] !== val) ||
    !Array.isArray(v.snapshot?.rows) ||
    !v.summary?.counts
  )
    return <p role="alert">行情证据的状态、版本或观察日与所选记录不一致。</p>;
  return <PriceFacts value={v} />;
}
export function ArchivedPrice({ path, identity }: { path: string; identity: PriceIdentity }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看本轮留存的日线行情证据</summary>
      {open && <ReadPriceObservation path={path} identity={identity} />}
    </details>
  );
}

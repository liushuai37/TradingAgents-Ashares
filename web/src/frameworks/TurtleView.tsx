import { useId, useState } from "react";
import { useMonitorSnapshot } from "../useMonitorSnapshot";
import { DailyArchiveView, type DailyObservationProps } from "./DailyArchiveView";
import { signalLabels } from "./automatic-signal-labels";
import type { FrameworkViewProps } from "./framework-route";
import "./turtle.css";

type Value = number | null;
type TurtleEvent = {
  id: string;
  kind: string;
  reason: string;
  unitsBefore: Value;
  unitsAfter: Value;
  price: Value;
};
type Point = {
  status: "warmup" | "observed" | "suspended" | "gap";
  tradeDate?: string;
  rawClose: Value;
  adjustedClose: Value;
  atr: Value;
  priorAtr?: Value;
  entryAtr?: Value;
  entryHigh: Value;
  exitLow: Value;
  units: Value;
  entryPrice: Value;
  lastUnitPrice: Value;
  nextAddPrice: Value;
  stopPrice: Value;
  events: TurtleEvent[];
};
type Row = Point & { date: string };
export type TurtleSnapshot = DailyObservationProps["identity"] & {
  frameworkId: string;
  variant: string;
  parameters: { atrPeriod: number; addStepN: number; stopN: number; maxUnits: number };
  summary: Point & { priceBasis: string };
  snapshot: { rows: Row[] };
};
const status = { warmup: "指标预热", observed: "已观察", suspended: "停牌", gap: "行情缺口" };
const reason: Record<string, string> = {
  channel_breakout: "收盘突破入场通道",
  half_atr_add: "达到加仓间隔",
  channel_exit: "收盘跌破退出通道",
  protective_stop: "触及保护性止损",
};
const num = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 });
const value = (n: Value) => (n == null || !Number.isFinite(n) ? "—" : num.format(n));
const labelKind = (kind: string) =>
  signalLabels[kind] ??
  ({ entry: "通道突破", add: "加仓", exit: "退出" } as Record<string, string>)[kind] ??
  kind;
function EventText({ event: e }: { event: TurtleEvent }) {
  return (
    <>
      {labelKind(e.kind)} · {reason[e.reason] ?? e.reason} · {value(e.unitsBefore)} → {value(e.unitsAfter)}{" "}
      单位 · 触发价 {value(e.price)}
    </>
  );
}
const series = [
  { field: "adjustedClose", label: "后复权收盘", color: "#1d5f70" },
  { field: "entryHigh", label: "入场上轨", color: "#b36b26" },
  { field: "exitLow", label: "退出下轨", color: "#6e5593" },
] as const;
function ChannelChart({ rows }: { rows: Row[] }) {
  const id = useId(),
    prices = rows.flatMap((r) =>
      series.map((s) => r[s.field]).filter((v): v is number => v != null && Number.isFinite(v)),
    );
  if (!prices.length) return <p>当前窗口没有可画的价格或通道。</p>;
  const low = Math.min(...prices),
    high = Math.max(...prices),
    span = high - low || 1;
  const x = (i: number) => 50 + (i * 555) / Math.max(1, rows.length - 1),
    y = (n: number) => 135 - ((n - low) * 115) / span;
  return (
    <figure className="turtle-chart">
      <figcaption id={id}>后复权收盘与入场、退出通道</figcaption>
      <svg viewBox="0 0 622 160" role="img" aria-labelledby={id}>
        {[high, low]
          .filter((v, i, a) => a.indexOf(v) === i)
          .map((v) => (
            <g key={v}>
              <line x1={48} x2={605} y1={y(v)} y2={y(v)} stroke="#d4ded7" />
              <text x={43} y={y(v) + 4} textAnchor="end">
                {value(v)}
              </text>
            </g>
          ))}
        {series.map((s) => {
          let previous = false;
          const path = rows
            .map((r, i) => {
              const n = r[s.field];
              if (n == null || !Number.isFinite(n)) {
                previous = false;
                return "";
              }
              const point = (previous ? "L" : "M") + x(i) + " " + y(n);
              previous = true;
              return point;
            })
            .join(" ");
          return <path key={s.field} d={path} fill="none" stroke={s.color} strokeWidth={2} />;
        })}
        <text x={50} y={155}>
          {rows[0]?.date}
        </text>
        <text x={605} y={155} textAnchor="end">
          {rows.at(-1)?.date}
        </text>
      </svg>
      <ul>
        {series.map((s) => (
          <li key={s.field}>
            <span style={{ backgroundColor: s.color }} />
            {s.label}
          </li>
        ))}
      </ul>
    </figure>
  );
}
export function TurtleFacts({ record: v }: { record: TurtleSnapshot }) {
  const s = v.summary,
    rows = v.snapshot.rows,
    p = v.parameters,
    channels = v.variant.split("-");
  return (
    <div className="framework-details turtle">
      <h4>
        {v.symbol} · 海龟 {v.variant} · 截至 {v.asOf}
      </h4>
      <p>
        {status[s.status] ?? s.status} · 日收盘确认 · 当前模拟持仓{" "}
        {s.units == null ? "未确定" : s.units + " 单位"}
      </p>
      <dl className="framework-facts">
        {Object.entries({
          "未复权收盘（元）": value(s.rawClose),
          后复权收盘: value(s.adjustedClose),
          ["入场上轨（" + channels[0] + "日）"]: value(s.entryHigh),
          ["退出下轨（" + channels[1] + "日）"]: value(s.exitLow),
          ["ATR（" + p.atrPeriod + "日）"]: value(s.atr),
          "入场时固定的 N": value(s.entryAtr ?? null),
          初始入场价: value(s.entryPrice),
          最近加仓或建仓价: value(s.lastUnitPrice),
          下一加仓价: value(s.nextAddPrice),
          保护性止损价: value(s.stopPrice),
        }).map(([key, v]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p>
        通道与 ATR 使用后复权日线。建仓时取前一交易日的 ATR 作为 N，用于本轮模拟持仓。每隔 {p.addStepN} N
        加仓，最多 {p.maxUnits} 个单位，止损距离 {p.stopN} N。
      </p>
      <h4>观察日模拟事件</h4>
      {s.events.length ? (
        <ul>
          {s.events.map((e) => (
            <li key={e.id}>
              <EventText event={e} />
            </li>
          ))}
        </ul>
      ) : (
        <p>该观察日没有确认的模拟交易事件。</p>
      )}
      <ChannelChart rows={rows} />
      <details>
        <summary>最近 {rows.length} 个开市日的指标与事件</summary>
        <div className="collection-table-scroll">
          <table className="collection-table">
            <thead>
              <tr>
                {["交易日", "状态", "后复权收盘", "入场上轨", "退出下轨", "ATR", "模拟单位", "模拟事件"].map(
                  (h) => (
                    <th key={h}>{h}</th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {rows
                .slice()
                .reverse()
                .map((r) => (
                  <tr key={r.date}>
                    <th scope="row">{r.date}</th>
                    <td>{status[r.status]}</td>
                    <td>{value(r.adjustedClose)}</td>
                    <td>{value(r.entryHigh)}</td>
                    <td>{value(r.exitLow)}</td>
                    <td>{value(r.atr)}</td>
                    <td>{value(r.units)}</td>
                    <td>
                      {r.events.length
                        ? r.events.map((e) => (
                            <div key={e.id}>
                              <EventText event={e} />
                            </div>
                          ))
                        : "—"}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
      <details>
        <summary>计算规则与行情版本</summary>
        <p>{v.ruleVersion}</p>
        <code>{v.dataVersion}</code>
      </details>
    </div>
  );
}
type Change = {
  layer: string;
  objectId: string;
  operation: string;
  before: TurtleEvent | null;
  after: TurtleEvent | null;
};
type DayChanges = { day: string; changes: Change[] };
type Events = { stateId: string; asOf: string; events: DayChanges[]; nextAfter: string | null };
function EventHistory({
  statePath,
  identity,
}: {
  statePath: string;
  identity: DailyObservationProps["identity"];
}) {
  const [open, setOpen] = useState(false),
    [after, setAfter] = useState(""),
    [cursors, setCursors] = useState([""]);
  const cursor = cursors.at(-1) ?? "",
    params = new URLSearchParams({ asOf: identity.asOf, limit: "20" });
  if (cursor) params.set("after", cursor);
  const read = useMonitorSnapshot<Events>(open ? statePath + "/events?" + params : null, false),
    page = read.data;
  const valid =
    page &&
    page.stateId === identity.stateId &&
    page.asOf === identity.asOf &&
    page.events.every((e) => e.day <= identity.asOf && (!cursor || e.day > cursor));
  return (
    <details className="framework-details" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>按日期查阅海龟事件</summary>
      {open && (
        <>
          <form
            className="framework-filter"
            onSubmit={(e) => {
              e.preventDefault();
              setCursors([after]);
            }}
          >
            <label>
              起始日期（不含）{" "}
              <input
                type="date"
                max={identity.asOf}
                value={after}
                onChange={(e) => setAfter(e.target.value)}
              />
            </label>
            <button>查询事件</button>
          </form>
          {read.error && (
            <p role="alert">
              {read.error} <button onClick={read.refresh}>重试读取事件</button>
            </p>
          )}
          {!page && !read.error && <p role="status">正在读取事件…</p>}
          {page &&
            (valid ? (
              <>
                <ul>
                  {page.events.map((e) => (
                    <li key={e.day}>
                      <strong>{e.day}</strong>
                      <ul>
                        {e.changes.map((c) => (
                          <li key={c.layer + c.objectId + c.operation}>
                            {signalLabels[c.operation] ?? c.operation} ·{" "}
                            {c.after || c.before ? (
                              <EventText event={(c.after ?? c.before)!} />
                            ) : (
                              labelKind(c.layer)
                            )}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
                {!page.events.length && <p>该区间没有海龟事件。</p>}
                <nav className="monitor-links">
                  {cursors.length > 1 && (
                    <button onClick={() => setCursors(cursors.slice(0, -1))}>上一页事件</button>
                  )}
                  {page.nextAfter && page.nextAfter > cursor && (
                    <button onClick={() => setCursors([...cursors, page.nextAfter!])}>下一页事件</button>
                  )}
                </nav>
              </>
            ) : (
              <p role="alert">返回的事件不属于当前状态或观察区间。</p>
            ))}
        </>
      )}
    </details>
  );
}
export function ReadTurtleObservation({ path, identity, statePath }: DailyObservationProps) {
  const read = useMonitorSnapshot<TurtleSnapshot>(path, false),
    v = read.data;
  if (read.error)
    return (
      <p role="alert">
        {read.error} <button onClick={read.refresh}>重试读取海龟观察</button>
      </p>
    );
  if (!v) return <p role="status">正在读取海龟观察…</p>;
  if (
    v.frameworkId !== "turtle" ||
    Object.entries(identity).some(([k, val]) => v[k as keyof typeof identity] !== val) ||
    !Array.isArray(v.summary?.events) ||
    !Array.isArray(v.snapshot?.rows) ||
    !v.snapshot.rows.every((r) => r.date <= identity.asOf)
  )
    return <p role="alert">海龟观察与所选状态、版本或截止日不一致。</p>;
  return (
    <>
      <TurtleFacts record={v} />
      {statePath && (
        <EventHistory key={identity.stateId + identity.asOf} identity={identity} statePath={statePath} />
      )}
    </>
  );
}
export default function TurtleView(props: FrameworkViewProps) {
  return (
    <DailyArchiveView
      {...props}
      subject="海龟日线状态"
      action="查看海龟状态"
      Detail={ReadTurtleObservation}
    />
  );
}

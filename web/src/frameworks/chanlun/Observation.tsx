import { useMemo, useState } from "react";
import { useMonitorSnapshot } from "../../useMonitorSnapshot";

export type StructureSummary = {
  counts: Record<string, number>;
  strokeStructureCounts?: Record<string, number>;
};
export type ChanlunSnapshot = { asOf: string; viewerUrl?: string | null; summary: StructureSummary };
type Obj = {
  id: string;
  start: string;
  end: string;
  status: string;
  level?: number;
  direction?: string;
  first_seen_at?: string;
  confirmed_at?: string;
  observed_at?: string;
  children?: string[];
  classification?: string;
  start_price?: string;
  end_price?: string;
  zd?: string;
  zg?: string;
  dd?: string;
  gg?: string;
};
type Bar = { date: string; high: string; low: string; close: string };
export type ObservationBody = {
  bars: Bar[];
  strokes: Obj[];
  segments: Obj[];
  centers: Obj[];
  moves: Obj[];
  fractals?: Obj[];
  merged?: Obj[];
  max_level?: number;
  stop_reason?: string;
  issues?: { code: string; at?: string; start?: string }[];
  stroke_structure?: { centers: Obj[]; moves: Obj[] };
};
type Full = {
  stateId: string;
  asOf: string;
  symbol: string;
  ruleVersion: string;
  dataVersion: string;
  snapshot: ObservationBody;
};

const layers = [
  ["bars", "日线"],
  ["strokes", "笔"],
  ["segments", "线段"],
  ["centers", "线段级中枢"],
  ["moves", "线段级走势"],
] as const;
const lifecycle: Record<string, string> = {
  confirmed: "已确认",
  forming: "形成中",
  unresolved: "待裁决",
  candidate: "候选",
  interrupted: "已中断",
};
const direction: Record<string, string> = { up: "上涨", down: "下跌", range: "盘整", undetermined: "待定" };
export function SnapshotFacts({ snapshot }: { snapshot: ChanlunSnapshot }) {
  return (
    <dl className="framework-facts">
      {layers.map(([id, label]) => (
        <div key={id}>
          <dt>{label}</dt>
          <dd>{snapshot.summary.counts[id] ?? "—"}</dd>
        </div>
      ))}
      <div>
        <dt>笔级中枢</dt>
        <dd>{snapshot.summary.strokeStructureCounts?.centers ?? "—"}</dd>
      </div>
      <div>
        <dt>笔级走势</dt>
        <dd>{snapshot.summary.strokeStructureCounts?.moves ?? "—"}</dd>
      </div>
    </dl>
  );
}

const groups = {
  centers: "线段级中枢",
  moves: "线段级走势",
  strokeCenters: "笔级中枢",
  strokeMoves: "笔级走势",
  segments: "线段",
  strokes: "笔",
} as const;
type Group = keyof typeof groups;
function Constituents({
  item,
  lookup,
  trail,
}: {
  item: Obj;
  lookup: Map<string, Obj | Bar>;
  trail: string[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>组成对象 · {item.children?.length ?? 0}</summary>
      {open && (
        <ul>
          {item.children?.map((id) => {
            const child = lookup.get(id);
            if (!child || trail.includes(id)) return <li key={id}>{id} · 该快照无可下钻记录</li>;
            return (
              <li key={id}>
                {id} ·{" "}
                {"date" in child ? (
                  `日线区间 ${child.low} 至 ${child.high}`
                ) : (
                  <>
                    {child.start} 至 {child.end} · {lifecycle[child.status] ?? child.status}
                    {child.children?.length ? (
                      <Constituents item={child} lookup={lookup} trail={[...trail, id]} />
                    ) : null}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
export function ObservationGeometry({ data, asOf }: { data: ObservationBody; asOf: string }) {
  const [windowSize, setWindowSize] = useState(250);
  const [group, setGroup] = useState<Group>("strokeCenters");
  const [selection, setSelection] = useState("");
  const lookup = useMemo(() => {
    const result = new Map<string, Obj | Bar>();
    for (const b of data.bars) if (b.date <= asOf) result.set(b.date, b);
    for (const collection of [
      data.merged,
      data.fractals,
      data.strokes,
      data.segments,
      data.centers,
      data.moves,
      data.stroke_structure?.centers,
      data.stroke_structure?.moves,
    ])
      for (const o of collection ?? []) if (o.end <= asOf) result.set(o.id, o);
    return result;
  }, [data, asOf]);
  const bars = data.bars.filter((bar) => bar.date <= asOf);
  const visible = bars.slice(-windowSize);
  if (!visible.length) return <p>该时点无可绘制的行情。</p>;
  const first = visible[0].date;
  const last = visible[visible.length - 1].date;
  const endsByCutoff = (x: Obj) => x.start <= last && x.end <= asOf && x.end >= first;
  const records =
    (group === "strokeCenters"
      ? data.stroke_structure?.centers
      : group === "strokeMoves"
        ? data.stroke_structure?.moves
        : data[group]) ?? [];
  const objects = records.filter(endsByCutoff).sort((a, b) => b.start.localeCompare(a.start));
  const selected = objects.find((o) => o.id === selection) ?? objects[0];
  const x = (i: number) => (visible.length === 1 ? 400 : 48 + (732 * i) / (visible.length - 1));
  const low = Math.min(...visible.map((b) => +b.low));
  const high = Math.max(...visible.map((b) => +b.high));
  const y = (p: number) => (high === low ? 90 : 152 - ((p - low) * 138) / (high - low));
  const indices = new Map(visible.map((b, i) => [b.date, i]));
  const at = (day: string) => x(indices.get(day) ?? (day < first ? 0 : visible.length - 1));
  return (
    <section aria-label="观察日结构明细" className="framework-geometry">
      <div className="framework-filter">
        <label>
          图表区间{" "}
          <select value={windowSize} onChange={(e) => setWindowSize(+e.target.value)}>
            <option value={250}>最近 250 根</option>
            <option value={60}>最近 60 根</option>
            <option value={Number.MAX_SAFE_INTEGER}>全部行情</option>
          </select>
        </label>
        <label>
          结构层{" "}
          <select
            value={group}
            onChange={(e) => {
              setGroup(e.target.value as Group);
              setSelection("");
            }}
          >
            {Object.entries(groups).map(([id, label]) => (
              <option value={id} key={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p>
        {first} 至 {last} · 后复权收盘价 · {objects.length} 个与区间相交的{groups[group]}
      </p>
      <svg role="img" aria-label={`截至 ${asOf} 的后复权收盘价和${groups[group]}`} viewBox="0 0 800 180">
        <title>{groups[group]}与日线收盘价</title>
        {objects.map((o) => {
          if (o.zg != null && o.zd != null) {
            const band = (a: string, b: string, core: boolean) => {
              const top = Math.max(14, y(+a)),
                bottom = Math.min(152, y(+b));
              return (
                bottom >= top && (
                  <rect
                    x={at(o.start)}
                    width={Math.max(1, at(o.end) - at(o.start))}
                    y={top}
                    height={Math.max(1, bottom - top)}
                    fill={core ? "#5483c1" : "#baa974"}
                    fillOpacity={core ? 0.23 : 0.16}
                    stroke={core ? "#4368a3" : "none"}
                    strokeDasharray={o.status === "confirmed" ? undefined : "4 3"}
                  />
                )
              );
            };
            return (
              <g key={o.id}>
                {o.gg != null && o.dd != null && band(o.gg, o.dd, false)}
                {band(o.zg, o.zd, true)}
              </g>
            );
          }
          return o.start_price && o.end_price ? (
            <line
              key={o.id}
              x1={at(o.start)}
              x2={at(o.end)}
              y1={y(+o.start_price)}
              y2={y(+o.end_price)}
              stroke="#976437"
              strokeDasharray={o.status === "confirmed" ? undefined : "5 3"}
            />
          ) : null;
        })}
        <polyline
          points={visible.map((b, i) => `${x(i).toFixed(1)},${y(+b.close).toFixed(1)}`).join(" ")}
          fill="none"
          stroke="#327462"
          strokeWidth="1.4"
        />
        {visible.length === 1 && <circle cx={400} cy={y(+visible[0].close)} r={3} fill="#327462" />}
        {selected && (
          <path d={`M ${at(selected.start)} 160 H ${at(selected.end)}`} stroke="#876039" strokeWidth="3">
            <title>{selected.id} 的结构区间</title>
          </path>
        )}
        <text x="0" y="19">
          {high.toFixed(2)}
        </text>
        <text x="0" y="154">
          {low.toFixed(2)}
        </text>
        <text x="48" y="178">
          {first}
        </text>
        <text x="780" y="178" textAnchor="end">
          {last}
        </text>
      </svg>
      {selected && (
        <>
          <label>
            结构对象{" "}
            <select value={selected.id} onChange={(e) => setSelection(e.target.value)}>
              {objects.map((o) => (
                <option value={o.id} key={o.id}>
                  {o.start} — {o.end} · L{o.level ?? 0} · {lifecycle[o.status] ?? o.status}
                </option>
              ))}
            </select>
          </label>
          <p>
            首次可见 {selected.first_seen_at ?? selected.observed_at ?? "未记录"} · 确认日{" "}
            {selected.confirmed_at ?? "尚无确认日期"}
            {selected.classification &&
              ` · 走势分类 ${direction[selected.classification] ?? selected.classification}`}
          </p>
          {selected.zd != null && (
            <p>
              中枢核心 {selected.zd} 至 {selected.zg} · 外围 {selected.dd} 至 {selected.gg}
            </p>
          )}
          <Constituents key={selected.id} item={selected} lookup={lookup} trail={[selected.id]} />
          <details>
            <summary>查看对象原文</summary>
            <pre>{JSON.stringify(selected, null, 2)}</pre>
          </details>
        </>
      )}
      {data.issues?.length ? (
        <details>
          <summary>传播待裁决项 · {data.issues.length}</summary>
          <ul>
            {data.issues.map((issue, i) => (
              <li key={issue.code + (issue.at ?? i)}>
                {issue.at} · {issue.code}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

export function ObservationDetail({
  path,
  identity,
}: {
  path: string;
  identity: Pick<Full, "asOf" | "symbol" | "stateId" | "dataVersion" | "ruleVersion">;
}) {
  const [open, setOpen] = useState(false);
  const { data, error, refresh } = useMonitorSnapshot<Full>(open ? path : null, false);
  const match =
    data && (Object.keys(identity) as (keyof typeof identity)[]).every((key) => data[key] === identity[key]);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看该时点的结构图与组成对象</summary>
      {open &&
        (error ? (
          <p role="alert">
            {error}{" "}
            <button type="button" onClick={refresh}>
              重试
            </button>
          </p>
        ) : !data ? (
          <p role="status">正在读取观察记录…</p>
        ) : match && data.snapshot ? (
          <ObservationGeometry data={data.snapshot} asOf={identity.asOf} />
        ) : (
          <p role="alert">观察记录的股票、日期或版本与当前证据不一致。</p>
        ))}
    </details>
  );
}

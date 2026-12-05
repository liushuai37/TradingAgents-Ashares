import { useEffect, useId, useRef, useState } from "react";

export type Structure = {
  id: string;
  start: string;
  end: string;
  status: string;
  level?: number;
  direction?: string;
  first_seen_at?: string;
  confirmed_at?: string;
  observed_at?: string;
  updated_at?: string;
  closed_at?: string;
  children?: string[];
  classification?: string;
  start_price?: string;
  end_price?: string;
  zd?: string;
  zg?: string;
  dd?: string;
  gg?: string;
};
export type Bar = { date: string; high: string; low: string; close: string };

export const groups = {
  strokeCenters: "笔级中枢",
  centers: "线段级中枢",
  strokes: "笔",
  segments: "线段",
  strokeMoves: "笔级走势",
  moves: "线段级走势",
} as const;
export type Group = keyof typeof groups;
export const groupKeys = Object.keys(groups) as Group[];
export const groupColors: Record<Group, string> = {
  strokes: "#24748a",
  segments: "#aa5a27",
  centers: "#375ab0",
  strokeCenters: "#518379",
  moves: "#633f94",
  strokeMoves: "#934469",
};
export const lifecycle: Record<string, string> = {
  confirmed: "已确认",
  forming: "形成中",
  unresolved: "待裁决",
  candidate: "候选",
  interrupted: "已中断",
};
export const direction: Record<string, string> = {
  up: "上涨",
  down: "下跌",
  range: "盘整",
  undetermined: "待定",
};
type Layer = { key: Group; objects: Structure[] };

export function knownAt(o: Structure, asOf: string) {
  return [o.end, o.first_seen_at, o.observed_at, o.confirmed_at, o.updated_at, o.closed_at].every(
    (date) => !date || date <= asOf,
  );
}

function moveLane(key: Group, o: Structure) {
  return key === "strokeMoves" ? "笔级" : `线段级 L${o.level ?? 1}`;
}

export function ObservationPlot({
  bars,
  visible,
  layers,
  selected,
  asOf,
}: {
  bars: Bar[];
  visible: Bar[];
  layers: Layer[];
  selected?: Structure;
  asOf: string;
}) {
  const clipId = useId();
  const svg = useRef<SVGSVGElement>(null);
  const [plotWidth, setPlotWidth] = useState(800);
  useEffect(() => {
    const element = svg.current;
    if (!element || !element.parentElement) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setPlotWidth(Math.max(220, Math.round(entry.contentRect.width)));
    });
    observer.observe(element.parentElement);
    return () => observer.disconnect();
  }, []);
  const indices = new Map(bars.map((bar, i) => [bar.date, i]));
  const first = visible[0].date,
    last = visible[visible.length - 1].date;
  const start = indices.get(first)!,
    end = indices.get(last)!;
  const left = 48,
    right = plotWidth - 20;
  const x = (index: number) =>
    end === start ? (left + right) / 2 : left + ((right - left) * (index - start)) / (end - start);
  const lanes = [
    ...new Set(
      layers
        .filter(({ key }) => key === "moves" || key === "strokeMoves")
        .flatMap(({ key, objects }) => objects.map((o) => moveLane(key, o))),
    ),
  ];
  const top = 16 + lanes.length * 22,
    bottom = top + 144;
  let low = Infinity,
    high = -Infinity;
  for (const b of visible) {
    low = Math.min(low, +b.low);
    high = Math.max(high, +b.high);
  }
  for (const { objects } of layers)
    for (const o of objects) {
      if (o.dd != null && o.gg != null) {
        low = Math.min(low, +o.dd);
        high = Math.max(high, +o.gg);
      }
    }
  const y = (p: number) =>
    high === low ? (top + bottom) / 2 : bottom - ((p - low) * (bottom - top)) / (high - low);
  const grid = high === low ? [high] : [high, (high + low) / 2, low];
  return (
    <svg ref={svg} role="img" aria-label={`截至 ${asOf} 的后复权收盘价与结构`} viewBox={`0 0 ${plotWidth} ${bottom + 29}`}>
      <title>后复权日线、笔、线段、中枢与走势证据区间</title>
      <defs>
        <clipPath id={clipId}>
          <path d={`M ${left} ${top - 2} H ${right + 1} V ${bottom + 2} H ${left} Z`} />
        </clipPath>
      </defs>
      {grid.map((v) => (
        <g key={v}>
          <text x="0" y={y(v) + 4}>
            {v.toFixed(2)}
          </text>
          <line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke="#dce6df" />
        </g>
      ))}
      {layers.map(({ key, objects }) => (
        <g key={key} data-layer={key}>
          {objects.map((o) => {
            const a = indices.get(o.start),
              b = indices.get(o.end);
            if (a === undefined || b === undefined) return null;
            const p = Math.max(start, a),
              q = Math.min(end, b);
            const x1 = x(p),
              x2 = x(q),
              width = Math.max(1, x2 - x1);
            const color = groupColors[key],
              dash = o.status === "confirmed" ? undefined : "5 3";
            const title = `${groups[key]} · ${o.start} 至 ${o.end} · ${lifecycle[o.status] ?? o.status}`;
            if (key === "strokeMoves" || key === "moves") {
              const lane = moveLane(key, o),
                yLane = 7 + 22 * lanes.indexOf(lane);
              const label = `${lane}走势 · ${direction[o.classification ?? ""] ?? "待定"}`;
              return (
                <g key={o.id} data-object={o.id}>
                  <title>
                    {title} · {label}
                  </title>
                  <line
                    x1={x1}
                    x2={x1 + width}
                    y1={yLane}
                    y2={yLane}
                    stroke={color}
                    strokeWidth="2.5"
                    strokeDasharray={dash}
                  />
                  {width > label.length * 12 && (
                    <text x={x1 + 2} y={yLane + 13} fill={color}>
                      {label}
                    </text>
                  )}
                </g>
              );
            }
            if (o.zg != null && o.zd != null) {
              return (
                <g key={o.id} data-object={o.id} clipPath={`url(#${clipId})`}>
                  <title>
                    {title} · {o.zd} 至 {o.zg}
                  </title>
                  {o.gg != null && o.dd != null && (
                    <rect
                      x={x1}
                      width={width}
                      y={y(+o.gg)}
                      height={Math.max(1, y(+o.dd) - y(+o.gg))}
                      fill={color}
                      fillOpacity="0.12"
                    />
                  )}
                  <rect
                    x={x1}
                    width={width}
                    y={y(+o.zg)}
                    height={Math.max(1, y(+o.zd) - y(+o.zg))}
                    fill={color}
                    fillOpacity="0.18"
                    stroke={color}
                    strokeDasharray={dash}
                  />
                </g>
              );
            }
            if (o.start_price == null || o.end_price == null) return null;
            const from = +o.start_price,
              to = +o.end_price;
            const price = (i: number) => (b === a ? from : from + ((to - from) * (i - a)) / (b - a));
            return (
              <line
                key={o.id}
                data-object={o.id}
                x1={x1}
                x2={x2}
                y1={y(price(p))}
                y2={y(price(q))}
                stroke={color}
                strokeDasharray={dash}
                strokeWidth={key === "segments" ? 2.8 : 1.5}
                clipPath={`url(#${clipId})`}
              >
                <title>{title}</title>
              </line>
            );
          })}
        </g>
      ))}
      <polyline
        points={visible.map((b, i) => `${x(start + i).toFixed(1)},${y(+b.close).toFixed(1)}`).join(" ")}
        fill="none"
        stroke="#58675d"
        strokeWidth="1.2"
      />
      {end === start && <circle cx={x(start)} cy={y(+visible[0].close)} r={3} fill="#58675d" />}
      {selected && (
        <path
          d={`M ${x(Math.max(start, indices.get(selected.start) ?? start))} ${bottom + 6} H ${x(Math.min(end, indices.get(selected.end) ?? end))}`}
          stroke="#876039"
          strokeWidth="2"
        >
          <title>{selected.id} 的结构区间</title>
        </path>
      )}
      <text x={left} y={bottom + 23}>
        {first}
      </text>
      {end !== start && (
        <text x={right} y={bottom + 23} textAnchor="end">
          {last}
        </text>
      )}
    </svg>
  );
}

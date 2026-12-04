import { useMemo, useState } from "react";
import { z } from "zod";
import { ChanObject } from "./ChanObject";

export { ChanObject } from "./ChanObject";

import { chanLayer, groupLabels, layerGroups, statusLabel } from "./chanlun-layers";
import { shanghaiDate } from "./chart-layers";
import { MethodTable } from "./MethodReadout";
import { TrendLines } from "./ReturnChart";
import { useSnapshot } from "./review-data";
import { api } from "./task-data";

const stamp = z.string().datetime({ offset: true });
const price = z.string().regex(/^\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?$/);
const status = z.enum(["candidate", "confirmed"]);
const indicator = z.number().nullable();
const snapshot = z.object({
  symbol: z.string(),
  period: z.literal("1d"),
  as_of: stamp,
  rule_version: z.string(),
  data_version: z.string(),
  evidence_ids: z.array(z.string()),
  availability_basis: z.string(),
  snapshot_source: z.enum(["frozen_report", "recomputed"]).optional(),
  merged_bars: z.array(
    z.object({
      id: z.string(),
      low: price,
      high: price,
      high_at: stamp,
      low_at: stamp,
      end_at: stamp,
      raw_ids: z.array(z.string()),
      status,
    }),
  ),
  fractals: z.array(
    z.object({
      center_id: z.string(),
      kind: z.enum(["top", "bottom"]),
      price,
      endpoint_at: stamp,
      available_at: stamp,
      confirmed_at: stamp.nullable(),
      status,
    }),
  ),
  macd: z.array(z.object({ ts: stamp, dif: indicator, dea: indicator, hist: indicator })),
  pending_ids: z.array(z.string()),
  chart_layers: z.array(chanLayer).optional(),
  coverage: z.record(z.string(), z.string()).optional(),
  rule_references: z
    .record(z.string(), z.object({ title: z.string(), source: z.string(), lessons: z.string() }))
    .optional(),
});
export type ChanSnapshot = z.infer<typeof snapshot>;

const day = (timestamp: string) => shanghaiDate.format(Date.parse(timestamp));
const numberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const value = (n: number | null) => (n === null ? "预热中" : numberFormat.format(n));

export function readChanlunSnapshot(payload: unknown, symbol: string, evidence: string, asOf: string) {
  const parsed = snapshot.safeParse(payload);
  if (
    parsed.success &&
    parsed.data.symbol === symbol &&
    parsed.data.evidence_ids.includes(evidence) &&
    day(parsed.data.as_of) === asOf
  )
    return parsed.data;
}

export function useChanlunSnapshot(taskId: string, evidence: string, symbol: string, asOf: string) {
  const [revision, setRevision] = useState(0);
  const path = `${api}/${encodeURIComponent(taskId)}/chanlun?${new URLSearchParams({ evidence, asOf })}`;
  const result = useSnapshot<unknown>(path, revision);
  const data = useMemo(
    () => readChanlunSnapshot(result.data, symbol, evidence, asOf),
    [result.data, symbol, evidence, asOf],
  );
  const error = result.error ?? (result.data !== undefined && !data ? "缠论结果与行情证据不符。" : "");
  return { data, error, path, retry: () => setRevision((n) => n + 1) };
}

const eventLabels: Record<string, string> = {
  added: "新增",
  confirmed: "确认",
  revoked: "撤销",
  revised: "修订",
};
const coverageLabels: Record<string, string> = {
  await_direction: "等待初始方向",
  no_data: "尚无行情",
  available: "可核对",
  insufficient_history: "预热不足",
  engineering: "工程规则",
  experimental: "实验规则",
  await_qualified_fractals: "等待合格的异类分型",
  await_qualified_strokes: "等待合格的已确认笔",
  await_completed_children: "等待同级已完成的次级结构",
  await_comparable_moves: "等待可比较的走势及力度证据",
  await_signal_structure: "等待合格的转折或回试结构",
};
const coverageGroups: Record<string, string> = {
  geometry: "几何",
  macd: "MACD",
  stroke: "笔",
  segment: "线段",
  center: "中枢",
  move: "走势",
  divergence: "背驰",
  buy_sell: "买卖点",
};
function ChanHistory({ path }: { path: string }) {
  const history = useSnapshot<{
    events: { observed_at: string; id: string; action: string; status: string; endpoint_at: string }[];
  }>(`${path}&history=true`);
  if (history.error) return <p role="alert">{history.error}</p>;
  if (!history.data) return <p role="status">正在按证据出现的先后重放…</p>;
  if (!history.data.events.length) return <p>截至所选日期没有结构变更。</p>;
  return (
    <MethodTable
      caption="逐根回放的结构变化"
      headings={["可见日", "对象", "变化", "当前状态", "端点日"]}
      rows={history.data.events.map((e) => [
        day(e.observed_at),
        e.id,
        eventLabels[e.action],
        statusLabel(e.status),
        day(e.endpoint_at),
      ])}
    />
  );
}

export function ChanlunReadout({
  data,
  locate,
  path,
}: {
  data: z.infer<typeof snapshot>;
  locate?: (date: string) => void;
  path?: string;
}) {
  const [view, setView] = useState<"geometry" | "macd" | "structures" | "history">("geometry");
  const [itemId, setItemId] = useState("");
  const selected = data.chart_layers?.find((l) => l.id === itemId);
  const byCenter = new Map(data.fractals.map((f) => [f.center_id, f]));
  const macdDates = useMemo(() => data.macd.map((row) => day(row.ts)), [data.macd]);
  const macdSeries = useMemo(
    () => [
      { label: "DIF", color: "#35664e", values: data.macd.map((row) => row.dif) },
      { label: "DEA", color: "#975a39", values: data.macd.map((row) => row.dea) },
      { label: "HIST", color: "#74869c", values: data.macd.map((row) => row.hist), type: "bar" as const },
    ],
    [data.macd],
  );
  return (
    <>
      <p className="ev-note">
        {data.symbol} · 截至 {day(data.as_of)} · 规则 {data.rule_version}
        {data.snapshot_source === "frozen_report"
          ? " · 报告冻结快照"
          : data.snapshot_source === "recomputed"
            ? " · 按截止日重算"
            : ""}
      </p>
      <fieldset className="ev-periods" aria-label="缠论计算明细">
        <button type="button" aria-pressed={view === "geometry"} onClick={() => setView("geometry")}>
          合并 K 线与分型
        </button>
        <button type="button" aria-pressed={view === "macd"} onClick={() => setView("macd")}>
          MACD
        </button>
        {data.chart_layers && (
          <button type="button" aria-pressed={view === "structures"} onClick={() => setView("structures")}>
            结构与信号
          </button>
        )}
        {path && (
          <button type="button" aria-pressed={view === "history"} onClick={() => setView("history")}>
            变更记录
          </button>
        )}
      </fieldset>
      {view === "geometry" ? (
        <>
          {data.pending_ids.length > 0 && (
            <p className="ev-note">
              初始方向待定，{data.pending_ids.length} 根日线正等待首对无包含关系的 K 线。
            </p>
          )}
          {data.merged_bars.length > 0 ? (
            <MethodTable
              caption="合并区间与分型（上海交易日）"
              headings={[
                "区间结束日",
                "最低价 / 来源日",
                "最高价 / 来源日",
                "区间状态",
                "分型 / 端点",
                "首次可见日",
                "分型确认日",
                "原始证据",
              ]}
              rows={data.merged_bars.map((bar) => {
                const f = byCenter.get(bar.id);
                const target = day(bar.end_at);
                return [
                  locate ? (
                    <button
                      key="locate"
                      type="button"
                      aria-label={`定位日线 ${target}`}
                      onClick={() => locate(target)}
                    >
                      {target}
                    </button>
                  ) : (
                    target
                  ),
                  `${bar.low} / ${day(bar.low_at)}`,
                  `${bar.high} / ${day(bar.high_at)}`,
                  bar.status === "confirmed" ? "已确认" : "候选",
                  f ? `${f.kind === "top" ? "顶" : "底"} · ${f.price} / ${day(f.endpoint_at)}` : "—",
                  f ? day(f.available_at) : "—",
                  f ? (f.confirmed_at ? day(f.confirmed_at) : "待确认") : "—",
                  bar.raw_ids.join("、"),
                ];
              })}
            />
          ) : (
            !data.pending_ids.length && <p className="ev-note">截至所选日期没有可合并的日线。</p>
          )}
        </>
      ) : view === "structures" ? (
        <>
          <p className="ev-note">笔采用资料的独立 K 线间距约定。线段及上层结构按资料中的实验规则自动识别。</p>
          <p>
            {layerGroups
              .map((g) => `${groupLabels[g]} ${data.chart_layers?.filter((l) => l.group === g).length ?? 0}`)
              .join(" · ")}
          </p>
          {data.coverage && (
            <p className="ev-note">
              {Object.entries(data.coverage)
                .map(([k, v]) => `${coverageGroups[k] ?? k} · ${coverageLabels[v] ?? v}`)
                .join("；")}
            </p>
          )}
          <MethodTable
            caption="结构及可见时间"
            headings={["结构", "级别", "状态", "端点", "确认日"]}
            rows={(data.chart_layers ?? [])
              .filter((l) => l.group !== "merged_bars")
              .map((l) => [
                <button
                  key={l.id}
                  type="button"
                  onClick={() => {
                    setItemId(l.id);
                    locate?.(l.endpointAt);
                  }}
                >
                  {l.label}
                </button>,
                l.level,
                statusLabel(l.status),
                l.endpointAt,
                l.confirmedAt ?? "—",
              ])}
          />
          {selected && <ChanObject data={data} item={selected} select={setItemId} />}
        </>
      ) : view === "history" && path ? (
        <ChanHistory path={path} />
      ) : (
        <>
          {data.macd.some((row) => row.dif !== null) && (
            <TrendLines dates={macdDates} series={macdSeries} label="缠论 MACD" />
          )}
          <MethodTable
            caption="原始日线收盘价 MACD（12、26、9）"
            headings={["交易日", "DIF", "DEA", "HIST"]}
            rows={data.macd.map((row, i) => [macdDates[i], value(row.dif), value(row.dea), value(row.hist)])}
          />
          {!data.macd.length && <p className="ev-note">截至所选日期没有收盘价。</p>}
        </>
      )}
      <p className="ev-note">
        {data.availability_basis} 数据版本 <code>{data.data_version}</code>
      </p>
    </>
  );
}

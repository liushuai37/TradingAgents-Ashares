import { type ReactNode, useMemo, useState } from "react";
import { CandleChart } from "./CandleChart";
import { ChanObject } from "./ChanObject";
import {
  type ComparisonResult,
  comparePath,
  comparisonResult,
  comparisonStart,
  names,
  type RangeMode,
  rangeDates,
  rangeOverlay,
  type Side,
  type Summary,
  sides,
  sourcesResult,
} from "./chan-range-data";
import { type ChanGroup, groupLabels, layerGroups, statusLabel } from "./chanlun-layers";
import { candlesFor } from "./evidence-bars";
import { MethodTable } from "./MethodReadout";
import { useSnapshot } from "./review-data";
import { api, taskHref } from "./task-data";
import "./chan-range.css";

type Props = {
  taskId: string;
  evidence: string;
  symbol: string;
  asOf: string;
  dates: string[];
  children?: ReactNode;
};
const fieldNames: Record<string, string> = {
  start: "起点",
  end: "端点",
  points: "锚点",
  status: "状态",
  confirmedAt: "确认日",
  availableAt: "可见日",
  revisionAvailableAt: "修订日",
  basis: "计算依据",
};
const basisNames: Record<string, string> = {
  zd: "ZD",
  zg: "ZG",
  dd: "DD",
  gg: "GG",
  area_ratio: "面积比",
  reference_area: "对照段面积",
  terminal_area: "末段面积",
  boundary_case: "分界情形",
  phase: "阶段",
  seed_type: "构造依据",
  reason: "判定说明",
  type: "类型",
  kind: "类型",
  quality: "口径",
};
const changeNames = { added: "新增", removed: "消失", changed: "改变" } as const;

function describe(row: Summary | null, fields: string[]) {
  if (!row) return "—";
  return (
    <>
      {row.points.map((p) => `${p.date} / ${p.price}`).join(" → ")}
      <br />
      {statusLabel(row.status)} · 确认 {row.confirmedAt ?? "待确认"}
      {fields.includes("availableAt") && <div>可见 {row.availableAt ?? "—"}</div>}
      {fields.includes("revisionAvailableAt") && <div>修订 {row.revisionAvailableAt ?? "—"}</div>}
      {(fields.includes("basis") || row.basis.zd !== undefined) && (
        <div>
          {Object.entries(row.basis)
            .map(([k, v]) => `${basisNames[k] ?? k} ${v}`)
            .join(" · ")}
        </div>
      )}
    </>
  );
}
function RangeBars({ side, panel }: { side: Side; panel: ComparisonResult["baseline"] }) {
  const [open, setOpen] = useState(false);
  const name = names[side];
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {name}行情明细（{panel.bars.length}）
      </summary>
      {open && (
        <>
          <p className="ev-note">
            数据版本 <code>{panel.dataVersion}</code>
          </p>
          <MethodTable
            caption={`${name}冻结日线`}
            headings={["交易日", "开盘", "最高", "最低", "收盘", "成交量（股）"]}
            rows={panel.bars.map((b) => [b.date, b.open, b.high, b.low, b.close, b.volume ?? "—"])}
          />
        </>
      )}
    </details>
  );
}
export function RangeResults({ result }: { result: ComparisonResult }) {
  const [layout, setLayout] = useState<"overlay" | "split">("overlay");
  const [shown, setShown] = useState({ baseline: true, comparison: true });
  const [hidden, setHidden] = useState<ChanGroup[]>(["merged_bars", "moves"]);
  const [candidate, setCandidate] = useState(true);
  const [selected, setSelected] = useState("");
  const [focus, setFocus] = useState<{ date: string }>();
  const candles = useMemo(
    () => ({ baseline: candlesFor(result.baseline.bars), comparison: candlesFor(result.comparison.bars) }),
    [result],
  );
  const layers = useMemo(() => {
    const build = (side: Side) =>
      shown[side]
        ? result[side].chart_layers
            .filter(
              (l) =>
                l.points.length &&
                !hidden.includes(l.group) &&
                l.status !== "unknown" &&
                (candidate || l.status === "confirmed"),
            )
            .map((l) => rangeOverlay(l, side))
        : [];
    const baseline = build("baseline"),
      comparison = build("comparison");
    return { baseline, comparison, combined: [...baseline, ...comparison] };
  }, [result, shown, hidden, candidate]);
  const groups = layerGroups.filter((g) =>
    sides.some((s) =>
      result[s].chart_layers.some((l) => l.group === g && l.points.length && l.status !== "unknown"),
    ),
  );
  const owner: Side = selected.startsWith("comparison/") ? "comparison" : "baseline";
  const picked = result[owner].chart_layers.find((l) => `${owner}/${l.id}` === selected);
  const { counts, items } = result.diff;
  const longer = result.baseline.start <= result.comparison.start ? "baseline" : "comparison";
  return (
    <div className="chan-range-result">
      <p>
        共同截止日 {result.asOf} · {result.symbol} ·{" "}
        {result.priceBasis === "unadjusted" ? "未复权" : result.priceBasis} · {result.ruleVersion}
      </p>
      <fieldset className="ev-periods">
        <legend>显示方式</legend>
        <button type="button" aria-pressed={layout === "overlay"} onClick={() => setLayout("overlay")}>
          同图叠加
        </button>
        <button type="button" aria-pressed={layout === "split"} onClick={() => setLayout("split")}>
          并排双图
        </button>
      </fieldset>
      <fieldset className="chan-range-legend">
        <legend>显示方案</legend>
        {sides.map((s) => (
          <label key={s}>
            <input
              type="checkbox"
              checked={shown[s]}
              onChange={(e) => setShown({ ...shown, [s]: e.target.checked })}
            />
            <i className={`chan-range-swatch ${s}`} />
            {names[s]}图层
          </label>
        ))}
      </fieldset>
      <fieldset className="chan-range-legend">
        <legend>结构图层</legend>
        {groups.map((g) => (
          <label key={g}>
            <input
              type="checkbox"
              checked={!hidden.includes(g)}
              onChange={() =>
                setHidden((old) => (old.includes(g) ? old.filter((k) => k !== g) : [...old, g]))
              }
            />
            {groupLabels[g]}
          </label>
        ))}
        <label>
          <input type="checkbox" checked={candidate} onChange={(e) => setCandidate(e.target.checked)} />
          显示候选
        </label>
      </fieldset>
      <div className="chan-range-grid">
        {sides.map((s) => (
          <section key={s} className="chan-range-pane">
            <h4>
              <i className={`chan-range-swatch ${s}`} />
              {names[s]}
            </h4>
            <p>
              {result[s].start} 至 {result[s].end} · {result[s].bars.length} 根日线
            </p>
            <p className="ev-note">
              {result[s].sources.map((p) => (
                <a
                  key={p.taskId + p.evidence}
                  href={taskHref(p.taskId)}
                  title={`${p.taskId} · ${p.evidence}`}
                >
                  {p.source === "Offline synthetic A-share sample" ? "离线合成样本" : p.source} · {p.evidence}{" "}
                  · {p.taskId.slice(0, 8)}
                </a>
              ))}
            </p>
            {layout === "split" && (
              <CandleChart
                data={candles[s]}
                symbol={result.symbol}
                period="day"
                showControls={false}
                ariaLabel={`${names[s]}日线与缠论结构 · ${result.symbol}`}
                studyLayers={layers[s]}
                focusRequest={focus}
                onStudyEvidence={setSelected}
              />
            )}
            <RangeBars side={s} panel={result[s]} />
          </section>
        ))}
      </div>
      {layout === "overlay" && (
        <CandleChart
          data={candles[longer]}
          symbol={result.symbol}
          period="day"
          showControls={false}
          ariaLabel={`基准与对照叠加日线 · ${result.symbol}`}
          studyLayers={layers.combined}
          focusRequest={focus}
          onStudyEvidence={setSelected}
        />
      )}
      {picked && (
        <section aria-label="对照结构证据">
          <h4>{names[owner]}图层证据</h4>
          <ChanObject
            item={picked}
            data={{ chart_layers: result[owner].chart_layers }}
            select={(id) => setSelected(`${owner}/${id}`)}
          />
        </section>
      )}
      <h4>共同区间的结构差异</h4>
      <p>
        {result.commonStart} 至 {result.commonEnd} · 新增 {counts.added} · 消失 {counts.removed} · 改变{" "}
        {counts.changed} · 一致 {counts.unchanged}
      </p>
      {items.length === 0 ? (
        <p className="ev-note">
          {counts.unchanged ? "共同区间内的可绘制结构没有变化。" : "共同区间内没有可比较的结构。"}
        </p>
      ) : (
        <MethodTable
          caption="相对于基准的变化"
          headings={["结构与变化", "基准", "对照", "定位"]}
          rows={items.flatMap((row) => {
            const obj = row.after ?? row.before;
            if (!obj) return [];
            return [
              [
                <>
                  {row.label} · {changeNames[row.change]}
                  <br />
                  级别 {obj.level} {row.fields.map((f) => fieldNames[f] ?? f).join("、")}
                </>,
                describe(row.before, row.fields),
                describe(row.after, row.fields),
                <button
                  key="locate"
                  type="button"
                  aria-label={`定位 ${row.label} ${obj.end}`}
                  onClick={() => setFocus({ date: obj.end })}
                >
                  定位
                </button>,
              ],
            ];
          })}
        />
      )}
    </div>
  );
}

function RangeSession({ taskId, evidence, symbol, asOf, dates, children }: Props) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<RangeMode>("start");
  const [extraKey, setExtraKey] = useState<string | null>(null);
  const days = useMemo(() => rangeDates(dates, asOf), [dates, asOf]);
  const first = days[0] ?? "",
    last = days.at(-1) ?? "";
  const [chosenBase, setBaseStart] = useState<string | null>(null);
  const baseStart = chosenBase ?? first;
  const [chosenStart, setStart] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [sourceAttempt, reloadSources] = useState(0);
  const sourcePath = `${api}/${encodeURIComponent(taskId)}/chanlun/compare/sources?${new URLSearchParams({ evidence, asOf })}`;
  const choices = useSnapshot<unknown>(open && mode === "expand" ? sourcePath : "", sourceAttempt);
  const parsed = useMemo(() => sourcesResult.safeParse(choices.data), [choices.data]);
  const extra = parsed.success
    ? parsed.data.sources
        .filter((s) => s.taskId !== taskId || s.evidence !== evidence)
        .sort((a, b) => a.start.localeCompare(b.start) || b.count - a.count)
    : [];
  const sourceKey = (s: (typeof extra)[number]) => `${s.taskId}/${s.evidence}`;
  const selectedSource = extraKey === null ? extra[0] : extra.find((s) => sourceKey(s) === extraKey);
  const start = chosenStart ?? comparisonStart(mode, days, baseStart, selectedSource);
  const response = useSnapshot<unknown>(open ? submitted : "", attempt);
  const checked = useMemo(() => comparisonResult.safeParse(response.data), [response.data]);
  const data =
    checked.success &&
    checked.data.symbol === symbol &&
    checked.data.asOf === asOf &&
    checked.data.mode === mode
      ? checked.data
      : undefined;
  const error = response.error || (response.data !== undefined && !data ? "对照结果与所选行情不符。" : "");
  function changeMode(next: RangeMode) {
    setSubmitted("");
    setMode(next);
    setExtraKey(null);
    setStart(null);
  }
  function changeSource(key: string) {
    setSubmitted("");
    setExtraKey(key);
    setStart(null);
  }
  const enough = (mode === "expand" && !!selectedSource) || days.length >= 2;
  const ordered = !!start && !!baseStart && (mode === "start" ? start > baseStart : start < baseStart);
  const looking = mode === "expand" && !choices.data && !choices.error;
  const canSubmit = enough && ordered && !looking && (!extraKey || !!selectedSource);
  return (
    <>
      {(!open || !data) && children}
      <details
        className="ev-details chan-range"
        onToggle={(e) => {
          setOpen(e.currentTarget.open);
          if (!e.currentTarget.open) setSubmitted("");
        }}
      >
        <summary>起点与范围对照</summary>
        {open && (
          <>
            <form
              className="chan-range-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!canSubmit) return;
                setSubmitted(comparePath(taskId, evidence, asOf, mode, start, baseStart, selectedSource));
                setAttempt((n) => n + 1);
              }}
            >
              <label>
                对照方式
                <select value={mode} onChange={(e) => changeMode(e.target.value as RangeMode)}>
                  <option value="start">调整起始点</option>
                  <option value="expand">扩大范围</option>
                </select>
              </label>
              {mode === "expand" && (
                <label>
                  扩展行情来源
                  <select
                    value={selectedSource ? sourceKey(selectedSource) : ""}
                    disabled={looking}
                    onChange={(e) => changeSource(e.target.value)}
                  >
                    <option value="">本份冻结行情</option>
                    {extra.map((s) => (
                      <option key={sourceKey(s)} value={sourceKey(s)}>
                        {s.start} 至 {s.end} · {s.count} 根 · {s.evidence} · {s.taskId.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                基准起始日
                <input
                  type="date"
                  required
                  min={first}
                  max={last}
                  value={baseStart}
                  onChange={(e) => {
                    setSubmitted("");
                    setBaseStart(e.target.value);
                  }}
                />
              </label>
              <label>
                对照起始日
                <input
                  type="date"
                  required
                  min={selectedSource?.start ?? first}
                  max={last}
                  value={start}
                  onChange={(e) => {
                    setSubmitted("");
                    setStart(e.target.value);
                  }}
                />
              </label>
              <button
                className="primary"
                type="submit"
                disabled={!canSubmit || (!!submitted && !response.data && !response.error)}
              >
                生成对照
              </button>
            </form>
            <p className="ev-note">
              两组均使用截至 {asOf} 的已收盘行情，各自从起始日重新计算。
              {mode === "expand" && "可将基准起点后移，再用本份行情向前扩展，或选择覆盖更早日期的同源证据。"}
            </p>
            {looking && <p role="status">正在查找可扩展的冻结行情…</p>}
            {mode === "expand" && (choices.error || (choices.data !== undefined && !parsed.success)) && (
              <p role="alert">
                其他冻结行情来源读取失败。{" "}
                <button type="button" onClick={() => reloadSources((n) => n + 1)}>
                  重试读取来源
                </button>
              </p>
            )}
            {mode === "expand" && !looking && !selectedSource && baseStart === first && first ? (
              <p role="status">
                当前已是这份行情最早日期，可向后选择基准起始日进行对照。
                {extra.length > 0 && "也可选择覆盖更早日期的扩展行情来源。"}
              </p>
            ) : !looking && !enough ? (
              <p role="status">当前范围内不足两根日线，请选择更早的冻结行情或调整回放截止日。</p>
            ) : (
              !looking &&
              !ordered && (
                <p role="status">
                  {mode === "start"
                    ? "对照起始日必须晚于基准起始日。"
                    : "扩大范围时，对照起始日必须早于基准起始日。"}
                </p>
              )
            )}
            {error && <p role="alert">{error}</p>}
            {submitted && !response.data && !error && <p role="status">正在按两个起点重算缠论结构…</p>}
            {data && <RangeResults key={submitted} result={data} />}
          </>
        )}
      </details>
    </>
  );
}
export function ChanRangeCompare(props: Props) {
  return <RangeSession key={`${props.taskId}/${props.evidence}/${props.asOf}`} {...props} />;
}

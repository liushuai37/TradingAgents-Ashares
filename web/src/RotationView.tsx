import { useEffect, useId, useMemo, useRef, useState } from "react";
import { type RotationResult, rotationDetails } from "../../src/data/ashares/rotation-metrics";
import { TrendChart } from "./ReturnChart";
import type { HeatmapData } from "./rotation-heatmap";
import "./rotation.css";
import "./dataset-results.css";

const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const rawNumber = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 17 });
const display = (n: number | null, unit = "") => (n === null ? "—" : number.format(n) + unit);

export function Heatmap({ result, end }: { result: HeatmapData; end: number }) {
  const node = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = node.current;
    if (!element) return;
    let cancelled = false,
      destroy: (() => void) | undefined;
    setFailed(false);
    import("./rotation-heatmap")
      .then(({ mountRotationHeatmap }) => {
        if (!cancelled) destroy = mountRotationHeatmap(element, result, end);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [result, end]);
  return (
    <figure>
      <figcaption>
        行业涨跌热力图 <small>截至所选日的最近 {Math.min(8, end + 1)} 个交易日</small>
      </figcaption>
      <div
        ref={node}
        role="img"
        aria-label="行业每日涨跌幅。暖色上涨，冷色下跌，空白表示缺失，可在日期明细表中读取数值。"
        hidden={failed}
        style={{ height: 60 + result.sectors.length * 22 }}
      />
      {failed && <p role="status">图表未能加载，可切换日期查阅当日行业明细。</p>}
      <p className="rotation-key">
        <i aria-hidden="true" /> 下跌 · 持平 · 上涨
      </p>
    </figure>
  );
}
function DayTable({ result, index }: { result: RotationResult; index: number }) {
  const id = useId();
  const rows = rotationDetails(result, index);
  return (
    <details open className="rotation-details">
      <summary>当日行业明细</summary>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: named overflow regions need keyboard scrolling. */}
      <section tabIndex={0} className="dq-table-scroll" aria-labelledby={id}>
        <table>
          <caption id={id}>{result.days[index]!.date} 申万一级行业排名与原始行情</caption>
          <thead>
            <tr>
              {["行业", "排名", "涨跌幅", "收盘点位", "成交额（万元）", "行业成交占比", "入榜连续天数"].map(
                (t) => (
                  <th scope="col" key={t}>
                    {t}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.code}>
                <th scope="row">
                  {s.name}
                  <small>{s.code}</small>
                </th>
                <td>{display(s.rank)}</td>
                <td>{display(s.pct, "%")}</td>
                <td>{s.close === null ? "—" : rawNumber.format(s.close)}</td>
                <td>{s.amount === null ? "—" : rawNumber.format(s.amount)}</td>
                <td>{display(s.sharePct, "%")}</td>
                <td>{display(s.streak)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </details>
  );
}
function HistoryTable({ result }: { result: RotationResult }) {
  const id = useId();
  return (
    <details className="rotation-details">
      <summary>逐日轮动与到期回顾</summary>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: named overflow regions need keyboard scrolling. */}
      <section tabIndex={0} className="dq-table-scroll" aria-labelledby={id}>
        <table>
          <caption id={id}>各交易日前五行业及截至 {result.query.asOf} 可核实的等权后续表现</caption>
          <thead>
            <tr>
              {[
                "交易日",
                "有效行业",
                "前五行业",
                "更换率",
                "排名相关系数",
                "分化（百分点）",
                "后续1日",
                "后续5日",
              ].map((t) => (
                <th scope="col" key={t}>
                  {t}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.days.map((d) => (
              <tr key={d.date}>
                <th scope="row">{d.date}</th>
                <td>
                  {d.rankedCount}/{result.sectors.length}
                </td>
                <td>{d.top.map((i) => result.sectors[i]!.name).join("、") || "—"}</td>
                <td>{display(d.replacementPct, "%")}</td>
                <td>{display(d.rankCorrelation)}</td>
                <td>{display(d.dispersionPp)}</td>
                <td>{display(d.forward1Pct, "%")}</td>
                <td>{display(d.forward5Pct, "%")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </details>
  );
}
export function RotationView({ result }: { result: RotationResult }) {
  const dayId = useId();
  const [selected, setSelected] = useState("");
  const dates = useMemo(() => result.days.map((d) => d.date), [result]);
  const replacements = useMemo(() => result.days.map((d) => d.replacementPct), [result]);
  const index = selected && dates.includes(selected) ? dates.indexOf(selected) : dates.length - 1;
  const day = result.days[index]!;
  return (
    <section className="rotation-view">
      <header>
        <div>
          <h2>申万一级行业轮动</h2>
          <p>
            {result.source} · {dates[0]} 至 {dates.at(-1)} · {result.sectors.length} 个行业
          </p>
        </div>
        <label htmlFor={dayId}>
          观察日{" "}
          <select id={dayId} value={day.date} onChange={(e) => setSelected(e.target.value)}>
            {dates.map((date) => (
              <option key={date}>{date}</option>
            ))}
          </select>
        </label>
      </header>
      <dl className="rotation-metrics">
        <div>
          <dt>前五更换率</dt>
          <dd>{display(day.replacementPct, "%")}</dd>
        </div>
        <div>
          <dt>排名相关系数</dt>
          <dd>{display(day.rankCorrelation)}</dd>
        </div>
        <div>
          <dt>行业分化</dt>
          <dd>
            {display(day.dispersionPp)} <small>个百分点</small>
          </dd>
        </div>
        <div>
          <dt>当日有效行业</dt>
          <dd>
            {day.rankedCount}
            <small> / {result.sectors.length}</small>
          </dd>
        </div>
      </dl>
      <Heatmap result={result} end={index} />
      <DayTable result={result} index={index} />
      <figure>
        <figcaption>
          前五行业更换率 <small>相较前一交易日新入榜的比例</small>
        </figcaption>
        <TrendChart label="前五更换率" dates={dates} values={replacements} percentage />
      </figure>
      <HistoryTable result={result} />
      <details className="rotation-details">
        <summary>计算口径与缺失说明</summary>
        <ul>
          {result.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </details>
    </section>
  );
}

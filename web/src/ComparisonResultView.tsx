import { useId, useMemo } from "react";
import type { ComparisonResult } from "../../src/data/ashares/comparison";
import { formatChange } from "./evidence-bars";
import { TrendLines } from "./ReturnChart";
import type { TrendSeries } from "./return-line";
import "./comparison.css";
import "./dataset-results.css";

const tracks = [
  { key: "stockPct", title: "个股", color: "#245d46", stroke: "solid" },
  { key: "industryPct", title: "行业", color: "#995122", stroke: "dashed" },
  { key: "benchmarkPct", title: "市场", color: "#365b96", stroke: "dotted" },
] as const;

function spread(value: number) {
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}`;
}

function DailyDetails({ comparison }: { comparison: ComparisonResult }) {
  const captionId = useId();
  return (
    <details className="comparison-details">
      <summary>逐日数据明细 · {comparison.points.length} 个观测日</summary>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can pan the table within its named region. */}
      <section className="dq-table-scroll" tabIndex={0} aria-labelledby={captionId}>
        <table>
          <caption id={captionId}>收盘价、复权因子与相对共同基日的涨跌幅</caption>
          <thead>
            <tr>
              {[
                "交易日",
                "个股收盘（元）",
                "复权因子",
                "行业收盘（点）",
                "市场收盘（点）",
                "个股涨跌幅",
                "行业涨跌幅",
                "市场涨跌幅",
              ].map((h) => (
                <th scope="col" key={h}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {comparison.points.map((p) => (
              <tr key={p.date}>
                <th scope="row">{p.date}</th>
                <td>{p.stockClose ?? "缺失"}</td>
                <td>{p.adjFactor ?? "缺失"}</td>
                <td>{p.industryClose ?? "缺失"}</td>
                <td>{p.benchmarkClose ?? "缺失"}</td>
                {tracks.map((t) => (
                  <td key={t.key}>{formatChange(p[t.key])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </details>
  );
}

export function ComparisonResultView({ comparison }: { comparison: ComparisonResult }) {
  const { query, industry, baseDate, endDate, source, summary, points, notes } = comparison;
  const dates = useMemo(() => points.map((p) => p.date), [points]);
  const identifiers = { stockPct: query.symbol, industryPct: industry.code, benchmarkPct: query.benchmark };
  const lines = useMemo<TrendSeries[]>(
    () =>
      tracks.map((t) => ({
        label: t.title,
        color: t.color,
        stroke: t.stroke,
        values: points.map((p) => p[t.key]),
      })),
    [points],
  );
  return (
    <section className="comparison-result">
      <header className="comparison-heading">
        <div>
          <h2>区间相对表现</h2>
          <p>
            查询范围 {query.from} 至 {query.asOf}
          </p>
        </div>
        <span className="comparison-source">{source}</span>
      </header>
      <div className="comparison-summary">
        <dl className="comparison-spread">
          <div>
            <dt>个股相对行业</dt>
            <dd>
              {spread(summary.excessIndustryPp)} <small>个百分点</small>
            </dd>
          </div>
          <div>
            <dt>个股相对市场</dt>
            <dd>
              {spread(summary.excessBenchmarkPp)} <small>个百分点</small>
            </dd>
          </div>
        </dl>
        <p className="comparison-caption">
          共同有效区间 {baseDate} 至 {endDate}。超额表现按两者区间涨跌幅相减计算。
        </p>
      </div>
      <figure className="comparison-chart">
        <figcaption>
          累计涨跌幅 <span>共同基日 {baseDate} = 0%</span>
        </figcaption>
        <ul className="comparison-legend">
          {tracks.map((t) => (
            <li key={t.key}>
              <span
                className="comparison-swatch"
                style={{ borderBlockStartColor: t.color, borderBlockStartStyle: t.stroke }}
                aria-hidden="true"
              />
              <span>
                {t.title} <code>{identifiers[t.key]}</code>
              </span>
              <strong>{formatChange(summary[t.key])}</strong>
            </li>
          ))}
        </ul>
        <TrendLines label="个股、行业与市场累计涨跌幅" dates={dates} series={lines} percentage />
      </figure>
      <p className="comparison-caption">
        行业基准 · {industry.name === industry.code ? industry.code : `${industry.name}（${industry.code}）`}{" "}
        · {industry.selection === "historical" ? "按历史行业归属匹配" : "手动指定的比较基准"}
      </p>
      {industry.periods && industry.periods.length > 0 && (
        <details className="comparison-details">
          <summary>核对行业归属记录 · {industry.periods.length} 段</summary>
          <p className="comparison-caption">
            数据表 <code>{industry.membershipSource}</code>
          </p>
          <ul className="comparison-notes">
            {industry.periods.map(({ from, toExclusive }) => (
              <li key={from}>
                {from} 纳入，{toExclusive ? `${toExclusive} 起剔除` : `截至 ${query.asOf} 仍有效`}
              </li>
            ))}
          </ul>
        </details>
      )}
      {notes.length > 0 && (
        <details className="comparison-details">
          <summary>计算口径、复权与数据缺口</summary>
          <ul className="comparison-notes">
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </details>
      )}
      <DailyDetails comparison={comparison} />
    </section>
  );
}

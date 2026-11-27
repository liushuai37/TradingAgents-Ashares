import { useId, useMemo } from "react";
import type { BreadthResult } from "../../src/data/ashares/breadth";
import { TrendLines } from "./ReturnChart";
import type { TrendSeries } from "./return-line";
import "./dataset-results.css";
import "./breadth.css";

const tracks = [
  { key: "advancing", label: "上涨", color: "#a85038", stroke: "solid" },
  { key: "declining", label: "下跌", color: "#266452", stroke: "dashed" },
  { key: "unchanged", label: "平盘", color: "#485d82", stroke: "dotted" },
] as const;
function dailyCount(point: BreadthResult["points"][number], key: (typeof tracks)[number]["key"]) {
  return point.stats?.advancePct == null ? null : point.stats[key];
}
function decimal(value: number | null, suffix = "") {
  return value === null ? "缺失" : value.toFixed(2) + suffix;
}
export function BreadthView({ result }: { result: BreadthResult }) {
  const { query, points, source, notes } = result;
  const latest = points.at(-1);
  const caption = useId();
  const dates = useMemo(() => points.map((p) => p.date), [points]);
  const series = useMemo<TrendSeries[]>(
    () =>
      tracks.map((t) => ({
        ...t,
        values: points.map((p) => dailyCount(p, t.key)),
      })),
    [points],
  );
  return (
    <section className="breadth-result">
      <header className="breadth-heading">
        <div>
          <h2>市场涨跌分布</h2>
          <p>
            {query.from} 至 {query.asOf} · {source}
          </p>
        </div>
        <span>{latest?.date} 开市日</span>
      </header>
      {latest?.stats ? (
        <dl className="breadth-latest">
          <div>
            <dt>上涨占比</dt>
            <dd>{decimal(latest.stats.advancePct, "%")}</dd>
          </div>
          <div>
            <dt>净上涨家数</dt>
            <dd>{latest.stats.netAdvancing ?? "缺失"}</dd>
          </div>
          <div>
            <dt>成交额（亿元）</dt>
            <dd>{decimal(latest.stats.amountYi)}</dd>
          </div>
        </dl>
      ) : (
        <p>开市日行情缺失。</p>
      )}
      <figure className="breadth-trend">
        <figcaption>
          涨跌家数走势
          <span className="breadth-legend">
            {tracks.map((t) => (
              <span key={t.key}>
                <i aria-hidden="true" style={{ borderColor: t.color, borderBlockStartStyle: t.stroke }} />
                {t.label}
              </span>
            ))}
          </span>
        </figcaption>
        <TrendLines dates={dates} series={series} label="涨跌家数" />
      </figure>
      <details>
        <summary>逐日广度明细 · {points.length} 个开市日</summary>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can scroll the full-width data table. */}
        <section className="dq-table-scroll" aria-labelledby={caption} tabIndex={0}>
          <table>
            <caption id={caption}>沪深北 A 股逐日家数与成交额</caption>
            <thead>
              <tr>
                {[
                  "交易日",
                  "有报价",
                  "上涨",
                  "下跌",
                  "平盘",
                  "涨跌缺失",
                  "上涨占比",
                  "净上涨",
                  "成交额（亿元）",
                  "金额缺失",
                ].map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {points.map(({ date, stats }) => (
                <tr key={date}>
                  <th scope="row">{date}</th>
                  {stats ? (
                    <>
                      <td>{stats.quoted}</td>
                      <td>{stats.advancing}</td>
                      <td>{stats.declining}</td>
                      <td>{stats.unchanged}</td>
                      <td>{stats.missingChange}</td>
                      <td>{decimal(stats.advancePct, "%")}</td>
                      <td>{stats.netAdvancing ?? "缺失"}</td>
                      <td>{decimal(stats.amountYi)}</td>
                      <td>{stats.missingAmount}</td>
                    </>
                  ) : (
                    <td colSpan={9}>开市日行情缺失</td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </details>
      <details>
        <summary>统计口径与覆盖范围</summary>
        <ul>
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </details>
    </section>
  );
}

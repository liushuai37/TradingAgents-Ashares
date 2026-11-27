import { type ReactNode, useId, useMemo, useState } from "react";
import type { DatasetResult } from "../../src/data/ashares/datasets";
import { DatasetBreakdown } from "./DatasetBreakdown";
import { chartUnits, datasetCandles, fieldLabel, trendFields, trendPoints } from "./dataset-display";
import { CandleChart } from "./EvidencePanel";
import { TrendChart } from "./ReturnChart";
import "./dataset-results.css";

function MarketChart({ result }: { result: DatasetResult }) {
  const bars = useMemo(() => datasetCandles(result), [result]);
  const chartKey = useMemo(
    () => JSON.stringify([result.dataset, result.symbol, bars]),
    [result.dataset, result.symbol, bars],
  );
  const units = chartUnits[result.dataset];
  const skipped = result.rows.length - bars.length;
  return (
    <section className="dq-plot">
      <div className="dq-plot-title">
        <h3>日 K 线</h3>
        <span>
          价格（{units.price}） · 成交量（{units.volume}）
        </span>
      </div>
      {bars.length > 0 && (
        <CandleChart
          key={chartKey}
          data={bars}
          symbol={result.symbol ?? result.label}
          period="day"
          pricePrecision={units.precision}
          volumePrecision={2}
        />
      )}
      {skipped > 0 && <p className="dq-note">有 {skipped} 行缺少完整日线，详见数据明细。</p>}
    </section>
  );
}

function MetricChart({ result, metrics }: { result: DatasetResult; metrics: string[] }) {
  const [choice, setChoice] = useState(metrics[0]);
  const metric = metrics.includes(choice) ? choice : metrics[0];
  const { dates, values } = useMemo(() => trendPoints(result, metric), [result, metric]);
  const label = fieldLabel(result.dataset, metric);
  return (
    <section className="dq-plot">
      <div className="dq-plot-title">
        <h3>指标走势</h3>
        {metrics.length > 1 ? (
          <label>
            指标{" "}
            <select value={metric} onChange={(e) => setChoice(e.target.value)}>
              {metrics.map((field) => (
                <option value={field} key={field}>
                  {fieldLabel(result.dataset, field)}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span>{label}</span>
        )}
      </div>
      {values.some((value) => value !== null) ? (
        <TrendChart dates={dates} values={values} label={label} />
      ) : (
        <p className="dq-note">本次结果没有可绘制的{label}。</p>
      )}
    </section>
  );
}

function DatasetPlot({ result }: { result: DatasetResult }) {
  if (chartUnits[result.dataset]) return <MarketChart result={result} />;
  const metrics = trendFields[result.dataset]?.filter((field) => result.fields.includes(field));
  if (metrics?.length) return <MetricChart result={result} metrics={metrics} />;
  return null;
}

export function DatasetTable({
  result,
  captionText = "数据明细",
}: {
  result: DatasetResult;
  captionText?: string;
}) {
  const caption = useId();
  const rowField =
    ["con_code", "holder_name", "trade_date", "cal_date", "report_date", "ann_date"].find((field) =>
      result.fields.includes(field),
    ) ?? result.fields[0];
  const fields = [rowField, ...result.fields.filter((field) => field !== rowField)].map((field) => ({
    field,
    position: result.fields.indexOf(field),
  }));
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can pan the table without moving focus out of it.
    <section tabIndex={0} aria-labelledby={caption} className="dq-table-scroll">
      <table>
        <caption id={caption}>{captionText}</caption>
        <thead>
          <tr>
            {fields.map(({ field }) => (
              <th scope="col" key={field}>
                {fieldLabel(result.dataset, field)}
                <small>{field}</small>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: this read-only response has fixed order and may contain identical rows without a unique key.
            <tr key={i}>
              {fields.map(({ field, position }) => {
                const value = row[position];
                const content = value ?? <span className="dq-missing">缺失</span>;
                return field === rowField ? (
                  <th key={field} scope="row">
                    {content}
                  </th>
                ) : (
                  <td key={field} data-numeric={typeof value === "number" || undefined}>
                    {content}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function DatasetResults({
  result,
  shownDescription,
  children,
}: {
  result: DatasetResult;
  shownDescription?: string;
  children?: ReactNode;
}) {
  return (
    <section className="paper dq-results" aria-label="查询结果">
      <header className="dq-result-head">
        <div>
          <span className="dq-result-origin">
            {result.source} · {result.dataset}
          </span>
          <h2>{result.symbol ? `${result.symbol} 查询结果` : "查询结果"}</h2>
        </div>
        {children}
      </header>
      <div className="dq-result-range">
        <span>
          {result.from} 至 {result.asOf}
        </span>
        <span>
          返回 {result.rows.length} 行 · 匹配 {result.matched} 行
        </span>
        {result.truncated && <strong>部分结果</strong>}
      </div>
      {shownDescription !== result.description && <p className="dq-note">{result.description}</p>}
      {result.rows.length > 0 ? (
        <>
          <DatasetPlot result={result} />
          <DatasetBreakdown result={result} />
          <DatasetTable result={result} />
        </>
      ) : (
        <p className="dq-empty">所选条件下未返回记录。</p>
      )}
    </section>
  );
}

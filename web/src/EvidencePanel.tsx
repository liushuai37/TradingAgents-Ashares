import { BarChartOutlined } from "@ant-design/icons";
import type { ExtensionSnapshot } from "../../src/web/evidence";
import { CandleChart } from "./CandleChart";
import { ChanlunChart } from "./ChanlunChart";
import { methodForSeries, methodOverlay, type Study } from "./method-overlays";
import { type LayerKind, StudyLayers } from "./StudyLayers";

export { CandleChart } from "./CandleChart";

import { useId, useMemo, useState } from "react";
import { adjustBars, availableBases, type Basis, basisLabels } from "./chart-adjustment";
import {
  aggregateBars,
  type Bar,
  candlesFor,
  type EvidenceSeries,
  formatChange,
  type Period,
  periods,
  relativeCloses,
} from "./evidence-bars";
import { ReturnChart } from "./ReturnChart";
import "./evidence.css";

export type { EvidenceSeries } from "./evidence-bars";

const prices = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const volumes = new Intl.NumberFormat("zh-CN");
const labels = { open: "开盘", high: "最高", low: "最低", close: "收盘", volume: "成交量（股）" } as const;
const priceFields = ["open", "high", "low", "close", "volume"] as const;

function display(value: number | null | undefined, field: "price" | "volume" = "price") {
  return value == null ? "缺失" : (field === "volume" ? volumes : prices).format(value);
}

function BarTable({
  bars,
  symbol,
  period,
  changes,
}: {
  bars: Bar[];
  symbol: string;
  period: Period;
  changes?: (number | null)[];
}) {
  const factors = period === "day" && bars.some((bar) => bar.adjFactor !== undefined);
  return (
    <details className="ev-details">
      <summary>
        数据明细 <span>{bars.length} 条</span>
      </summary>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: enables keyboard scrolling of wide market tables */}
      <section className="ev-scroll" aria-label="行情数据明细" tabIndex={0}>
        <table>
          <caption>
            {symbol} · {periods[period]}（按日期升序）
          </caption>
          <thead>
            <tr>
              <th scope="col">日期</th>
              {priceFields.map((field) => (
                <th key={field} scope="col">
                  {labels[field]}
                </th>
              ))}
              {factors && <th scope="col">当日复权因子</th>}
              {changes && <th scope="col">相对基准</th>}
            </tr>
          </thead>
          <tbody>
            {bars.map((bar, i) => (
              <tr key={bar.date}>
                <th scope="row">{bar.date}</th>
                {priceFields.map((field) => (
                  <td key={field}>{display(bar[field], field === "volume" ? "volume" : "price")}</td>
                ))}
                {factors && <td>{bar.adjFactor ?? "缺失"}</td>}
                {changes && <td>{formatChange(changes[i])}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </details>
  );
}

function Snapshot({
  series,
  researchId,
  studies,
  onEvidence,
}: {
  series: EvidenceSeries;
  researchId?: string;
  studies: Study[];
  onEvidence?: (id: string) => void;
}) {
  const [period, setPeriod] = useState<Period>("day");
  const [returns, setReturns] = useState(false);
  const [basis, setBasis] = useState<Basis>("raw");
  const [hidden, setHidden] = useState<LayerKind[]>([]);
  const [focusRequest, setFocusRequest] = useState<{ date: string }>();
  const showStudies = period === "day" && basis === "raw" && !returns;
  const choices = availableBases(series.bars, series.priceBasis);
  const adjusted = useMemo(() => adjustBars(series.bars, basis), [series.bars, basis]);
  const displayedPeriod = returns ? "day" : period;
  const bars = useMemo(() => aggregateBars(adjusted, displayedPeriod), [adjusted, displayedPeriod]);
  const data = useMemo(() => candlesFor(bars), [bars]);
  const chan = studies.find((s) => s.result.method === "chan-theory");
  const otherStudies = useMemo(() => studies.filter((s) => s.result.method !== "chan-theory"), [studies]);
  const chanCutoff = chan?.result.asOf ?? series.asOf;
  const chanCandles = useMemo(
    () => (researchId && chanCutoff ? candlesFor(series.bars.filter((b) => b.date <= chanCutoff)) : []),
    [series.bars, researchId, chanCutoff],
  );
  const viewPath = researchId
    ? `/api/research/tasks/${encodeURIComponent(researchId)}/evidence/${encodeURIComponent(series.evidence)}/chart/${period}?adjustment=${basis}`
    : undefined;
  const studyLayers = useMemo(
    () =>
      showStudies
        ? otherStudies.flatMap((s) =>
            s.result.overlays
              .filter((l) => !hidden.includes(l.kind))
              .map((l) => ({ overlay: methodOverlay(l, s.evidence), evidence: s.evidence })),
          )
        : [],
    [showStudies, otherStudies, hidden],
  );
  const performance = useMemo(() => relativeCloses(adjusted), [adjusted]);
  const latest = bars.at(-1);
  const source = series.source === "Offline synthetic A-share sample" ? "离线合成样本" : series.source;
  const rawLabel = series.priceBasis === "unadjusted" ? "未复权" : series.priceBasis || "口径未知";
  const axisNote = (
    <div className="ev-axis-note">
      <span>成交量单位 · 股</span>
      <span className="ev-legend">
        <i className="ev-up" />
        收高 <i className="ev-down" />
        收低
      </span>
      <span>
        {data.length} 根{periods[period]}
      </span>
    </div>
  );
  const chartTitle = basis === "raw" ? "原始 K 线图" : `${basisLabels[basis]} K 线图`;
  const regularChart = (
    <section className="ev-price-chart" aria-label={chartTitle}>
      <h3>{chartTitle}</h3>
      <CandleChart
        key={[researchId, series.evidence, period, basis].join("/")}
        data={data}
        symbol={series.symbol}
        period={period}
        ariaLabel={`${series.symbol} ${periods[period]} · ${chartTitle}`}
        studyLayers={studyLayers}
        focusRequest={focusRequest}
        onStudyEvidence={onEvidence}
        viewPath={viewPath}
      />
      {axisNote}
    </section>
  );
  return (
    <>
      <div className="ev-toolbar">
        <span className="ev-code">{series.symbol}</span>
        <fieldset className="ev-periods" aria-label="行情视图">
          <button type="button" aria-pressed={!returns} onClick={() => setReturns(false)}>
            K 线
          </button>
          <button type="button" aria-pressed={returns} onClick={() => setReturns(true)}>
            区间表现
          </button>
        </fieldset>
      </div>
      <div className="ev-quote">
        <strong>{returns ? formatChange(performance.change) : display(latest?.close)}</strong>
        <span>{returns ? "区间收盘涨跌幅" : `${series.currency || "币种未知"} · 期末收盘`}</span>
        {!returns && (
          <fieldset className="ev-periods ev-select-period" aria-label="K 线周期">
            {(Object.keys(periods) as Period[]).map((p) => (
              <button type="button" key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>
                {periods[p]}
              </button>
            ))}
          </fieldset>
        )}
      </div>
      <div className="ev-provenance">
        <span>{source}</span>
        {choices.length > 1 ? (
          <label>
            价格口径{" "}
            <select value={basis} onChange={(e) => setBasis(e.target.value as Basis)}>
              {choices.map((b) => (
                <option key={b} value={b}>
                  {b === "raw" ? rawLabel : basisLabels[b]}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span>{rawLabel}</span>
        )}
        <span>截至 {series.asOf || "未知"}</span>
        <span>证据 {series.evidence}</span>
      </div>
      {basis !== "raw" && (
        <p className="ev-note">
          {basis === "qfq"
            ? "前复权以快照最后交易日的因子为基准。"
            : "后复权价为原价乘当日 Tushare 累计因子。"}
          缺因子的日线留空，成交量保留原值。
        </p>
      )}
      {choices.length === 1 && series.priceBasis === "unadjusted" && (
        <p className="ev-note">这份快照没有可用的复权因子。</p>
      )}
      {otherStudies.map((s) => (
        <StudyLayers
          key={s.evidence}
          study={s}
          hidden={hidden}
          enabled={showStudies && data.length > 0}
          toggle={(kind) =>
            setHidden((old) => (old.includes(kind) ? old.filter((k) => k !== kind) : [...old, kind]))
          }
          open={onEvidence}
          focus={(date) => setFocusRequest({ date })}
        />
      ))}
      {returns ? (
        <ReturnChart bars={bars} performance={performance} />
      ) : (
        <>
          {period !== "day" && <p className="ev-note">仅聚合快照内的交易日，末期截至最后一条记录。</p>}
          {data.length > 0 && regularChart}
          {data.length < bars.length && (
            <p className="ev-note">有 {bars.length - data.length} 条开高低收不全，保留在明细中。</p>
          )}
          {bars.length === 0 && <p className="ev-note">这份快照没有日线记录。</p>}
        </>
      )}
      <BarTable
        bars={bars}
        symbol={series.symbol}
        period={displayedPeriod}
        changes={returns ? performance.changes : undefined}
      />
      {researchId && chanCutoff && chanCandles.length > 0 && (
        <ChanlunChart
          taskId={researchId}
          evidence={series.evidence}
          asOf={chanCutoff}
          symbol={series.symbol}
          candles={chanCandles}
          archived={chan?.result.version === "1.0.0"}
        />
      )}
    </>
  );
}

export function EvidencePanel({
  series,
  selectedEvidence,
  researchId,
  onSelect,
  extensions,
  onEvidence,
}: {
  series: EvidenceSeries[];
  researchId?: string;
  selectedEvidence?: string;
  onSelect?: (id: string) => void;
  extensions?: ExtensionSnapshot[];
  onEvidence?: (id: string) => void;
}) {
  const heading = useId();
  const [chosen, setChosen] = useState("");
  const active = series.find((item) => item.evidence === (selectedEvidence ?? chosen)) ?? series[0];
  const studies = useMemo(
    () =>
      active
        ? (extensions ?? []).flatMap((item) => {
            const result = methodForSeries(item, active);
            return result ? [{ evidence: item.evidence, result }] : [];
          })
        : [],
    [active, extensions],
  );
  return (
    <section className="ev-panel" aria-labelledby={heading}>
      <div className="ev-heading">
        <h2 id={heading}>
          <BarChartOutlined aria-hidden="true" />
          行情证据
        </h2>
        {series.length > 1 && (
          <select
            aria-label="选择行情证据"
            value={active.evidence}
            onChange={(e) => {
              setChosen(e.target.value);
              onSelect?.(e.target.value);
            }}
          >
            {series.map((item) => (
              <option key={item.evidence} value={item.evidence}>
                {item.evidence} · {item.symbol}
              </option>
            ))}
          </select>
        )}
      </div>
      {active ? (
        <Snapshot
          key={`${researchId}-${active.evidence}`}
          series={active}
          researchId={researchId}
          studies={studies}
          onEvidence={onEvidence}
        />
      ) : (
        <div className="ev-empty">
          <strong>暂无行情证据</strong>
          <p>研究调用日线工具并保存快照后，可在这里核对 K 线和成交量。</p>
        </div>
      )}
    </section>
  );
}

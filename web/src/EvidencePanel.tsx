import { BarChartOutlined } from "@ant-design/icons";
import type { Chart, KLineData } from "klinecharts";
import { useEffect, useId, useMemo, useRef, useState } from "react";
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

const upColor = "#ba5c4b";
const downColor = "#32775e";
const noChangeColor = "#78847b";
const changeColors = { upColor, downColor, noChangeColor };
const prices = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const volumes = new Intl.NumberFormat("zh-CN");
const labels = { open: "开盘", high: "最高", low: "最低", close: "收盘", volume: "成交量（股）" } as const;
const priceFields = ["open", "high", "low", "close", "volume"] as const;

function display(value: number | null | undefined, field: "price" | "volume" = "price") {
  return value == null ? "缺失" : (field === "volume" ? volumes : prices).format(value);
}

export function CandleChart({
  data,
  symbol,
  period,
  pricePrecision = 2,
  volumePrecision = 0,
}: {
  data: KLineData[];
  symbol: string;
  period: Period;
  pricePrecision?: number;
  volumePrecision?: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const element = host.current;
    if (!element || !data.length) return;
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    setError(false);
    import("klinecharts")
      .then(({ init, dispose }) => {
        if (cancelled) return;
        const chart = init(element, {
          locale: "zh-CN",
          timezone: "Asia/Shanghai",
          layout: { barSpaceLimit: { max: 240 }, pane: { dragEnabled: false } },
          hotkey: { enabled: false },
          styles: {
            grid: { horizontal: { color: "#e0e6de", style: "dashed" }, vertical: { show: false } },
            candle: {
              bar: {
                ...changeColors,
                upBorderColor: upColor,
                upWickColor: upColor,
                downBorderColor: downColor,
                downWickColor: downColor,
                noChangeBorderColor: noChangeColor,
                noChangeWickColor: noChangeColor,
              },
              priceMark: { high: { show: false }, low: { show: false }, last: changeColors },
              tooltip: { showRule: "follow_cross", showType: "rect" },
            },
            indicator: { tooltip: { showRule: "none" } },
            xAxis: { axisLine: { show: false }, tickText: { color: "#616e63", size: 10 } },
            yAxis: { axisLine: { show: false }, tickText: { color: "#616e63", size: 10 } },
            separator: { color: "#dbe2d9" },
          },
        });
        if (!chart) throw new Error("图表初始化失败");
        let observer: ResizeObserver | undefined;
        cleanup = () => {
          observer?.disconnect();
          dispose(element);
        };
        chart.setDataLoader({
          getBars: ({ type, callback }) => callback(type === "init" ? data : [], false),
        });
        chart.setSymbol({ ticker: symbol, pricePrecision, volumePrecision });
        chart.setPeriod({ type: period, span: 1 });
        chart.createIndicator({
          name: "VOL",
          paneId: "volume",
          shortName: "成交量",
          calcParams: [],
          styles: { bars: [{ ...changeColors, style: "fill" }] },
          // The built-in VOL replaces absent values with zero, which changes an incomplete snapshot.
          calc: (bars) => bars.map(({ open, close, volume }) => ({ open, close, volume })),
        });
        chart.setPaneOptions({ id: "volume", height: 58, minHeight: 45, dragEnabled: false });
        const fit = () => fitChart(chart, element, data.length);
        observer = new ResizeObserver(fit);
        observer.observe(element);
        fit();
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [data, symbol, period, pricePrecision, volumePrecision]);
  return (
    <>
      <div
        ref={host}
        className="ev-chart"
        hidden={error}
        role="img"
        aria-label={`${symbol} ${periods[period]}与成交量，数值见下方数据明细`}
      />
      {error && (
        <p className="ev-note" role="status">
          无法绘制图表，可展开数据明细查看数值。
        </p>
      )}
    </>
  );
}

function fitChart(chart: Chart, element: HTMLElement, count: number) {
  chart.resize();
  const width = chart.getSize("candle_pane", "main")?.width || element.clientWidth - 64;
  const space = Math.max(3, Math.min(240, width / (Math.min(count, 60) + 0.8)));
  chart.setBarSpace(space);
  chart.setOffsetRightDistance(Math.max(8, space * 0.35));
  chart.scrollToRealTime();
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
                {changes && <td>{formatChange(changes[i])}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </details>
  );
}

function Snapshot({ series }: { series: EvidenceSeries }) {
  const [period, setPeriod] = useState<Period>("day");
  const [returns, setReturns] = useState(false);
  const displayedPeriod = returns ? "day" : period;
  const bars = useMemo(() => aggregateBars(series.bars, displayedPeriod), [series.bars, displayedPeriod]);
  const data = useMemo(() => candlesFor(bars), [bars]);
  const performance = useMemo(() => relativeCloses(series.bars), [series.bars]);
  const latest = bars.at(-1);
  const source = series.source === "Offline synthetic A-share sample" ? "离线合成样本" : series.source;
  const basis = series.priceBasis === "unadjusted" ? "未复权" : series.priceBasis || "口径未知";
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
        <span>{basis}</span>
        <span>截至 {series.asOf || "未知"}</span>
        <span>证据 {series.evidence}</span>
      </div>
      {returns ? (
        <ReturnChart bars={bars} performance={performance} />
      ) : (
        <>
          {period !== "day" && <p className="ev-note">仅聚合快照内的交易日，末期截至最后一条记录。</p>}
          {data.length > 0 && <CandleChart data={data} symbol={series.symbol} period={period} />}
          {data.length < bars.length && (
            <p className="ev-note">有 {bars.length - data.length} 条开高低收不全，保留在明细中。</p>
          )}
          {bars.length === 0 && <p className="ev-note">这份快照没有日线记录。</p>}
          {data.length > 0 && (
            <div className="ev-axis-note">
              <span>下栏 · 成交量（股）</span>
              <span className="ev-legend">
                <i className="ev-up" />
                收高 <i className="ev-down" />
                收低
              </span>
              <span>
                {data.length} 根{periods[period]}
              </span>
            </div>
          )}
        </>
      )}
      <BarTable
        bars={bars}
        symbol={series.symbol}
        period={displayedPeriod}
        changes={returns ? performance.changes : undefined}
      />
    </>
  );
}

export function EvidencePanel({
  series,
  selectedEvidence,
  onSelect,
}: {
  series: EvidenceSeries[];
  selectedEvidence?: string;
  onSelect?: (id: string) => void;
}) {
  const heading = useId();
  const [chosen, setChosen] = useState("");
  const active = series.find((item) => item.evidence === (selectedEvidence ?? chosen)) ?? series[0];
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
        <Snapshot key={active.evidence} series={active} />
      ) : (
        <div className="ev-empty">
          <strong>暂无行情证据</strong>
          <p>研究调用日线工具并保存快照后，可在这里核对 K 线和成交量。</p>
        </div>
      )}
    </section>
  );
}

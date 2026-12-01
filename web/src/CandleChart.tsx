import type { Chart, KLineData, OverlayCreate } from "klinecharts";
import { useEffect, useRef, useState } from "react";
import { ChartControls } from "./ChartControls";
import {
  indicatorReading,
  type Kind,
  overlays,
  plotLayers,
  rectangle,
  shanghaiDate,
  studyMarker,
} from "./chart-layers";
import { type Period, periods } from "./evidence-bars";
import { useChartView } from "./useChartView";
import "./chart-controls.css";

const upColor = "#ba5c4b";
const downColor = "#32775e";
const noChangeColor = "#78847b";
const changeColors = { upColor, downColor, noChangeColor };
export function CandleChart({
  data,
  symbol,
  period,
  pricePrecision = 2,
  volumePrecision = 0,
  viewPath,
  studyLayers,
  focusRequest,
  onStudyEvidence,
  showControls = true,
  ariaLabel,
}: {
  data: KLineData[];
  symbol: string;
  period: Period;
  pricePrecision?: number;
  volumePrecision?: number;
  viewPath?: string;
  studyLayers?: { overlay: OverlayCreate; evidence: string }[];
  focusRequest?: { date: string };
  onStudyEvidence?: (id: string) => void;
  showControls?: boolean;
  ariaLabel?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  const { view, busy, error: saveError, change, reload } = useChartView(viewPath);
  const chartRef = useRef<Chart | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [drawError, setDrawError] = useState("");
  const [chartInstance, setChartInstance] = useState<Chart | null>(null);
  const [readings, setReadings] = useState<string[]>([]);
  function cancel() {
    chartRef.current?.removeOverlay({ groupId: "drawing" });
    setDrawing(false);
  }
  function draw(type: Kind, label: string) {
    const chart = chartRef.current;
    if (!chart) return;
    setDrawing(true);
    setDrawError("");
    chart.createOverlay({
      name: overlays[type],
      groupId: "drawing",
      extendData: label,
      onDrawEnd: ({ overlay }) => {
        const points = overlay.points.flatMap((p) => {
          const bar = data.find((item) => item.timestamp === p.timestamp);
          return bar && typeof p.value === "number" && Number.isFinite(p.value) && p.value > 0
            ? [
                {
                  date: shanghaiDate.format(bar.timestamp),
                  price: Number(p.value.toFixed(Math.max(4, pricePrecision))),
                },
              ]
            : [];
        });
        queueMicrotask(() => {
          cancel();
          if (points.length !== (type === "note" ? 1 : 2)) {
            setDrawError("请选择有行情的日期和有效价格。");
            return;
          }
          void change({
            ...view,
            layers: [...view.layers, { id: crypto.randomUUID(), type, label, points, visible: true }],
          });
        });
      },
    });
  }
  useEffect(() => {
    const element = host.current;
    if (!element || !data.length) return;
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    setError(false);
    setChartInstance(null);
    setReadings([]);
    setDrawing(false);
    import("klinecharts")
      .then(({ init, dispose, registerOverlay, getSupportedOverlays }) => {
        if (cancelled) return;
        for (const template of [rectangle, studyMarker])
          if (!getSupportedOverlays().includes(template.name)) registerOverlay(template);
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
            indicator: { tooltip: { showRule: "always" } },
            xAxis: { axisLine: { show: false }, tickText: { color: "#616e63", size: 10 } },
            yAxis: { axisLine: { show: false }, tickText: { color: "#616e63", size: 10 } },
            separator: { color: "#dbe2d9" },
          },
        });
        if (!chart) throw new Error("图表初始化失败");
        chartRef.current = chart;
        let frame = 0;
        let observer: ResizeObserver | undefined;
        cleanup = () => {
          cancelAnimationFrame(frame);
          observer?.disconnect();
          chartRef.current = null;
          dispose(element);
        };
        chart.setDataLoader({
          getBars: ({ type, callback }) => callback(type === "init" ? data : [], false),
        });
        chart.setSymbol({ ticker: symbol, pricePrecision, volumePrecision });
        chart.setPeriod({ type: period, span: 1 });
        if (view.volume) {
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
        }
        plotLayers(chart, view);
        if (view.main !== "none" || view.oscillator !== "none") {
          // Read the chart's own calculation after its asynchronous data loader has populated the panes.
          const deadline = performance.now() + 3000;
          const read = () => {
            const indicators = chart
              .getIndicators()
              .filter((i) => i.paneId === "study" || i.paneId === "candle_pane");
            if (indicators.every((i) => i.result.length === data.length))
              setReadings(indicators.map(indicatorReading));
            else if (performance.now() < deadline) frame = requestAnimationFrame(read);
            else setReadings(["指标暂未返回"]);
          };
          frame = requestAnimationFrame(read);
        }
        setChartInstance(chart);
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
  }, [data, symbol, period, pricePrecision, volumePrecision, view]);
  useEffect(() => {
    if (!chartInstance || chartInstance !== chartRef.current) return;
    chartInstance.removeOverlay({ groupId: "method-evidence" });
    for (const item of studyLayers ?? [])
      chartInstance.createOverlay({
        ...item.overlay,
        onClick: () => onStudyEvidence?.(item.evidence),
      });
  }, [chartInstance, studyLayers, onStudyEvidence]);
  useEffect(() => {
    if (focusRequest && chartInstance && chartInstance === chartRef.current)
      chartInstance.scrollToTimestamp(Date.parse(`${focusRequest.date}T00:00:00+08:00`));
  }, [chartInstance, focusRequest]);
  return (
    <>
      {showControls && (
        <ChartControls
          data={data}
          view={view}
          onChange={change}
          disabled={busy || !!saveError || !chartInstance}
          onDraw={draw}
          onCancel={cancel}
          drawing={drawing}
          persistent={!!viewPath}
        />
      )}
      {saveError && (
        <p className="ev-note" role="status">
          {saveError}{" "}
          <button type="button" onClick={reload}>
            重新载入图层
          </button>
        </p>
      )}
      {drawError && (
        <p className="ev-note" role="status">
          {drawError}
        </p>
      )}
      <div
        ref={host}
        className="ev-chart"
        hidden={error}
        role="img"
        aria-label={ariaLabel ?? `${symbol} ${periods[period]}，数值见下方数据明细`}
      />
      {readings.length > 0 && <p className="ev-note">末根 K 线指标 · {readings.join("；")}</p>}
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

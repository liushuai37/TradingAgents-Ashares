import { BarChart, LineChart } from "echarts/charts";
import { GridComponent, TooltipComponent } from "echarts/components";
import { init, use } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { formatChange } from "./evidence-bars";

use([BarChart, LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

export type TrendSeries = {
  label: string;
  values: (number | null)[];
  color: string;
  stroke?: "solid" | "dashed" | "dotted";
  type?: "bar" | "line";
};

export function mountTrendLines(
  node: HTMLElement,
  dates: string[],
  series: TrendSeries[],
  percentage = false,
) {
  const chart = init(node, undefined, { renderer: "canvas" });
  chart.setOption({
    animation: false,
    grid: { left: 16, right: 22, top: 22, bottom: 10, outerBoundsMode: "same" },
    tooltip: {
      trigger: "axis",
      renderMode: "richText",
      confine: true,
      valueFormatter: (value: unknown) =>
        typeof value === "number" ? (percentage ? formatChange(value) : String(value)) : "缺失",
    },
    xAxis: {
      type: "category",
      data: dates,
      boundaryGap: false,
      axisTick: { show: false },
      axisLine: { lineStyle: { color: "#d1dacf" } },
      axisLabel: {
        color: "#617164",
        hideOverlap: true,
        fontSize: 10,
        formatter: (date: string) => date.slice(5),
      },
    },
    yAxis: {
      type: "value",
      splitNumber: 4,
      axisLabel: { color: "#617164", formatter: percentage ? "{value}%" : "{value}", fontSize: 10 },
      splitLine: { lineStyle: { type: "dashed", color: "#dce3d9" } },
    },
    series: series.map(({ label, values, color, stroke, type }) => ({
      name: label,
      type: type ?? "line",
      data: values,
      connectNulls: false,
      smooth: false,
      symbol: "circle",
      showSymbol: dates.length <= 40,
      symbolSize: 6,
      itemStyle: { color },
      lineStyle: { width: 2.5, color, type: stroke ?? "solid" },
      areaStyle: series.length === 1 ? { color: "#a3bc9b", opacity: 0.16 } : undefined,
    })),
  });
  const observer = new ResizeObserver(() => chart.resize());
  observer.observe(node);
  return () => {
    observer.disconnect();
    chart.dispose();
  };
}

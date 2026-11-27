import { LineChart } from "echarts/charts";
import { GridComponent, TooltipComponent } from "echarts/components";
import { init, use } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { formatChange } from "./evidence-bars";

use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

export function mountTrendLine(
  node: HTMLElement,
  dates: string[],
  values: (number | null)[],
  label: string,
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
    series: [
      {
        name: label,
        type: "line",
        data: values,
        connectNulls: false,
        smooth: false,
        symbol: "circle",
        symbolSize: 6,
        itemStyle: { color: "#386d51" },
        lineStyle: { width: 2.5, color: "#386d51" },
        areaStyle: { color: "#a3bc9b", opacity: 0.16 },
      },
    ],
  });
  const observer = new ResizeObserver(() => chart.resize());
  observer.observe(node);
  return () => {
    observer.disconnect();
    chart.dispose();
  };
}

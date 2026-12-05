import { HeatmapChart } from "echarts/charts";
import { GridComponent, TooltipComponent, VisualMapComponent } from "echarts/components";
import { init, use } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";

use([HeatmapChart, GridComponent, TooltipComponent, VisualMapComponent, CanvasRenderer]);

export type HeatmapData = { sectors: { name: string }[]; days: { date: string; pct: (number | null)[] }[] };
export function mountRotationHeatmap(node: HTMLElement, result: HeatmapData, end: number) {
  const days = result.days.slice(Math.max(end - 7, 0), end + 1);
  const data = days.flatMap((day, x) => day.pct.flatMap((n, y) => (n === null ? [] : [[x, y, n]])));
  const bound = Math.max(1, ...data.map((cell) => Math.ceil(Math.abs(cell[2]!))));
  const chart = init(node, undefined, { renderer: "canvas" });
  chart.setOption({
    animation: false,
    grid: { left: 84, right: 12, top: 6, bottom: 32 },
    xAxis: {
      type: "category",
      data: days.map((d) => d.date.slice(5)),
      axisLabel: { hideOverlap: true, fontSize: 11 },
    },
    yAxis: {
      type: "category",
      inverse: true,
      data: result.sectors.map((s) => s.name),
      axisLabel: { interval: 0, fontSize: 11 },
    },
    visualMap: {
      show: false,
      min: -bound,
      max: bound,
      inRange: { color: ["#38778b", "#edefe5", "#b15a35"] },
    },
    tooltip: {
      confine: true,
      renderMode: "richText",
      formatter: (p: { value: [number, number, number] }) => {
        const [x, y, pct] = p.value;
        return days[x]!.date + "  " + result.sectors[y]!.name + "  " + pct.toFixed(2) + "%";
      },
    },
    series: [
      { type: "heatmap", data, itemStyle: { borderWidth: 1, borderColor: "#fff" }, label: { show: false } },
    ],
  });
  const observer = new ResizeObserver(() => chart.resize());
  observer.observe(node);
  return () => {
    observer.disconnect();
    chart.dispose();
  };
}

import type { KLineData } from "klinecharts";
import type { PriceSeries } from "../../src/web/evidence";

export { relativeCloses } from "../../src/web/relative-closes";

export type EvidenceSeries = PriceSeries;
export type Bar = PriceSeries["bars"][number];

export const periods = { day: "日线", week: "周线", month: "月线" } as const;
export type Period = keyof typeof periods;

export function formatChange(value: number | null | undefined) {
  if (value == null) return "缺失";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function bucket(day: string, period: "week" | "month") {
  if (period === "month") return day.slice(0, 7);
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

/** Group only the dates present in this tool result, including a partially observed final period. */
export function aggregateBars(bars: Bar[], period: Period): Bar[] {
  if (period === "day") return bars;
  const grouped: Bar[] = [];
  let lastKey = "";
  for (const bar of bars) {
    const key = bucket(bar.date, period);
    if (key !== lastKey) {
      grouped.push({ ...bar });
      lastKey = key;
      continue;
    }
    const row = grouped[grouped.length - 1];
    row.date = bar.date;
    row.close = bar.close;
    row.high = row.high === null || bar.high === null ? null : Math.max(row.high, bar.high);
    row.low = row.low === null || bar.low === null ? null : Math.min(row.low, bar.low);
    row.volume = row.volume === null || bar.volume === null ? null : row.volume + bar.volume;
  }
  return grouped;
}

export function candlesFor(bars: Bar[]): KLineData[] {
  return bars.flatMap(({ date, open, high, low, close, volume }) => {
    if (open === null || high === null || low === null || close === null) return [];
    return [
      {
        timestamp: Date.parse(`${date}T00:00:00+08:00`),
        open,
        high,
        low,
        close,
        ...(volume === null ? {} : { volume }),
      },
    ];
  });
}

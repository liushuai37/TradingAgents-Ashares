import type { DailyBar } from "../capabilities.js";

/** Synthetic prices in CNY and volume in shares, solely for the offline research example. */
export const SAMPLE = {
  symbol: "600519.SH",
  bars: [
    { date: "2026-11-16", open: 100, high: 102, low: 99, close: 101, volume: 100000, revision: "final" },
    { date: "2026-11-17", open: 101, high: 104, low: 100, close: 103, volume: 120000, revision: "final" },
    { date: "2026-11-18", open: 102, high: 103, low: 99, close: 100, volume: 95000, revision: "final" },
    { date: "2026-11-19", open: 101, high: 105, low: 100, close: 104, volume: 135000, revision: "final" },
    { date: "2026-11-20", open: 104, high: 106, low: 102, close: 105, volume: 110000, revision: "final" },
  ] satisfies [DailyBar, ...DailyBar[]],
};

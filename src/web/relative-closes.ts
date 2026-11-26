type Close = { date: string; close: number | null };

/** One baseline for the report, the plot and its data table. Preserve gaps on the date axis. */
export function relativeCloses(bars: readonly Close[]) {
  const observed = bars.filter((bar): bar is { date: string; close: number } => bar.close !== null);
  const base = observed.at(0);
  const last = observed.at(-1);
  function fromBase(value: number | null) {
    return !base || base.close === 0 || value === null ? null : ((value - base.close) / base.close) * 100;
  }
  return {
    base,
    last,
    change: fromBase(last?.close ?? null),
    changes: bars.map((bar) => fromBase(bar.close)),
  };
}

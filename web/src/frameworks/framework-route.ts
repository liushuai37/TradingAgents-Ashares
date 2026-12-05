export type FrameworkSelection = { framework?: string; symbol?: string; state?: string; asOf?: string };
export const priceFrameworkId = "price-evidence";
export const priceFrameworkName = "日线行情证据复核";
export const turtleFrameworkId = "turtle";
export const dragonFrameworkId = "dragon-tiger";
export const frameworkName = (id: string) =>
  id === "chanlun"
    ? "缠论"
    : id === priceFrameworkId
      ? priceFrameworkName
      : id === turtleFrameworkId
        ? "海龟交易"
        : id === dragonFrameworkId
          ? "龙虎榜披露"
          : id;

export function frameworkHref(selection: FrameworkSelection = {}) {
  const params = new URLSearchParams({ view: "frameworks" });
  for (const key of ["framework", "symbol", "state", "asOf"] as const) {
    const value = selection[key];
    if (value) params.set(key, value);
  }
  return `#${params}`;
}

export type Framework = {
  id: string;
  name: string;
  viewId: string;
  description: string;
  samplingPeriods: string[];
  operations: string[];
  skills: string[];
  tools: string[];
};

export type FrameworkViewProps = {
  framework: Framework;
  symbol: string;
  state: string;
  asOf: string;
  onSelect?: (state: string, asOf: string) => void;
};

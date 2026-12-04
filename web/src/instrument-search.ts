import { dataApi, symbolInputs } from "./dataset-query";
import { request } from "./task-data";

export type InstrumentKind = "stock" | "index" | "industry";
export type Instrument = {
  symbol: string;
  name: string;
  market?: string;
  level?: string;
  status?: string;
  category?: string;
  published?: boolean;
};
export type InstrumentPage = {
  items: Instrument[];
  total: number;
  updatedAt: string;
  stale: boolean;
  warnings?: string[];
};

export const pageSize = 20;
export type DirectoryResult = { page: InstrumentPage } | { error: string } | null;

export async function readDirectory(path: string, signal: AbortSignal): Promise<DirectoryResult> {
  try {
    return { page: await request<InstrumentPage>(path, { signal }) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "目录请求失败" };
  }
}

// Keep display names for selections made in this tab when the query form remounts.
const selections = new Map<string, Instrument>();
export function rememberInstrument(kind: InstrumentKind, item: Instrument) {
  selections.set(`${kind}/${item.symbol}`, item);
}

export function lookupInstrument(kind: InstrumentKind, symbol: string) {
  return selections.get(`${kind}/${symbol}`);
}

const directoryLabels: Record<string, string> = {
  SSE: "上交所",
  SZSE: "深交所",
  BSE: "北交所",
  CSI: "中证",
  CNI: "国证",
  SW: "申万",
  L: "上市",
  D: "退市",
  P: "暂停上市",
  L1: "一级行业",
  L2: "二级行业",
  L3: "三级行业",
};
export function instrumentMetadata(item: Instrument) {
  const publication = item.published === false ? "当前未发布" : undefined;
  const labels = [item.market, item.level, item.category, item.status, publication]
    .filter((part): part is string => Boolean(part))
    .map((part) => directoryLabels[part] ?? part);
  return [...new Set(labels)].join(" · ");
}

export function instrumentPagePath(kind: InstrumentKind, query: string, offset: number) {
  const params = new URLSearchParams({ kind, q: query, limit: String(pageSize), offset: String(offset) });
  return `${dataApi}/instruments?${params}`;
}

export function manualSymbol(kind: InstrumentKind, text: string) {
  const symbol = text.trim().toUpperCase();
  return new RegExp(`^(?:${symbolInputs[kind].pattern})$`).test(symbol) ? symbol : "";
}

export function moveOption(active: number, count: number, direction: 1 | -1) {
  if (count === 0) return -1;
  if (active < 0) return direction === 1 ? 0 : count - 1;
  return Math.max(0, Math.min(active + direction, count - 1));
}

export function keyCommand(key: string, open: boolean, composing: boolean) {
  if (composing) return null;
  if (key === "ArrowDown") return "next";
  if (key === "ArrowUp") return "previous";
  if (!open) return null;
  if (key === "Enter") return "choose";
  if (key === "Escape") return "close";
  return null;
}

export function enterChoice(items: Instrument[], active: number, total: number | undefined, query: string) {
  return items[active] ?? (total === 1 && query ? items[0] : undefined);
}

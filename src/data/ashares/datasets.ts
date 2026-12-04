import { DataError } from "../errors.js";
import { defaultDatasetFrom, planDataset, TUSHARE_DATASETS, type TushareDataset } from "./catalog.js";
import { requestTushareTable, type TushareOptions } from "./tushare.js";

export type Cell = string | number | null;
export type DatasetQuery = { dataset: string; asOf: string; symbol?: string; from?: string; limit?: number };
export type DatasetResult = {
  dataset: string;
  label: string;
  description: string;
  source: string;
  from: string;
  asOf: string;
  symbol?: string;
  fields: string[];
  rows: Cell[][];
  matched: number;
  truncated: boolean;
};

function invalid(reason: string) {
  return new DataError("invalid", reason, { source: "Tushare" });
}
function malformed() {
  return new DataError("unavailable", "Tushare returned an unexpected table structure", {
    source: "Tushare",
  });
}
function cell(value: unknown): Cell {
  if (value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value)))
    return value;
  throw malformed();
}

export function readTushareTable(data: unknown, required: readonly string[]) {
  if (!data || typeof data !== "object" || !("fields" in data) || !("items" in data)) throw malformed();
  const { fields, items } = data;
  if (!Array.isArray(fields) || !Array.isArray(items) || new Set(fields).size !== fields.length)
    throw malformed();
  const columns = required.map((key) => [key, fields.indexOf(key)] as const);
  if (items.length && columns.some(([, index]) => index === -1)) throw malformed();
  const records = items.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== fields.length) throw malformed();
    return Object.fromEntries(columns.map(([key, index]) => [key, cell(row[index])]));
  });
  return { records, more: "has_more" in data && data.has_more === true };
}

export async function queryTushareDataset(
  input: DatasetQuery,
  options: TushareOptions & { signal?: AbortSignal } = {},
): Promise<DatasetResult> {
  const { dataset, asOf, limit = 50 } = input;
  if (!Object.hasOwn(TUSHARE_DATASETS, dataset)) throw invalid("未知的 Tushare 数据集");
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid("记录数必须在 1 到 200 之间");
  const from = input.from ?? defaultDatasetFrom(dataset, asOf);
  const plan = planDataset(dataset, { ...input, from, to: asOf, asOf });
  const meta = TUSHARE_DATASETS[dataset as TushareDataset];
  const records: Record<string, unknown>[] = [];
  let more = false;
  let previousPage = "";
  // Some gateways expose a continuation flag but ignore offsets. Keep the evidence bounded
  // and mark its coverage explicitly when a complete result cannot be established.
  for (let page = 0; page < 4; page++) {
    const params = page === 0 ? plan.params : { ...plan.params, offset: records.length };
    const raw = await requestTushareTable(plan.api_name, params, plan.fields, options, options.signal);
    const batch = readTushareTable(raw, plan.fields);
    const signature = JSON.stringify(batch.records);
    if (page && (!batch.records.length || previousPage === signature)) break;
    previousPage = signature;
    records.push(...batch.records);
    more = batch.more;
    if (!more) break;
  }
  const selected = plan.select(records);
  const fields = [...meta.fields];
  return {
    dataset,
    label: meta.label,
    description: meta.description,
    source: "Tushare",
    from,
    asOf,
    ...(input.symbol ? { symbol: input.symbol.trim().toUpperCase() } : {}),
    fields,
    rows: selected.slice(0, limit).map((row) => fields.map((key) => cell(row[key]))),
    matched: selected.length,
    truncated: more || selected.length > limit,
  };
}

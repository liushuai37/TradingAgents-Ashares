import { DataError } from "../errors.js";
import { type Cell, readTushareTable } from "./datasets.js";
import { instrumentCodes } from "./symbols.js";
import { requestTushareTable, type TushareOptions } from "./tushare.js";

export type InstrumentKind = "stock" | "index" | "industry";
export type Instrument = {
  symbol: string;
  name: string;
  market: string;
  status?: string;
  level?: string;
  published?: boolean;
  category?: string;
  pinyin?: string;
};
export type InstrumentDirectory = {
  kind: InstrumentKind;
  source: "Tushare";
  items: Instrument[];
  coverage: Record<string, number>;
  warnings?: string[];
};

type Row = Record<string, Cell>;
type Options = TushareOptions & { signal?: AbortSignal };
type Source = {
  api: string;
  key: string;
  partitions: string[];
  fields: [string, ...string[]];
  extra?: Record<string, string>;
  normalize: (row: Row, partition: string) => Instrument | undefined;
};

function invalidTable() {
  return new DataError("unavailable", "Tushare 证券目录返回了无法识别的记录", { source: "Tushare" });
}

function text(row: Row, key: string) {
  const value = row[key];
  if (typeof value !== "string" || !value.trim()) throw invalidTable();
  return value.trim();
}

const stockExchanges = { SSE: ".SH", SZSE: ".SZ", BSE: ".BJ" } as const;

function stock(row: Row, status: string): Instrument | undefined {
  if (text(row, "curr_type") !== "CNY") return;
  const symbol = text(row, "ts_code");
  const market = text(row, "exchange") as keyof typeof stockExchanges;
  if (!Object.hasOwn(stockExchanges, market) || !instrumentCodes.stock.test(symbol)) throw invalidTable();
  if (!symbol.endsWith(stockExchanges[market]) || row.list_status !== status) throw invalidTable();
  const pinyin = typeof row.cnspell === "string" ? row.cnspell.trim() : "";
  return { symbol, name: text(row, "name"), market, status, ...(pinyin ? { pinyin } : {}) };
}

function index(row: Row, market: string): Instrument {
  const symbol = text(row, "ts_code");
  const pattern = market === "SW" ? instrumentCodes.industry : instrumentCodes.index;
  if (!pattern.test(symbol) || row.market !== market) throw invalidTable();
  const category = typeof row.category === "string" ? row.category.trim() : "";
  return { symbol, name: text(row, "name"), market, ...(category ? { category } : {}) };
}

function industry(row: Row, level: string): Instrument {
  const symbol = text(row, "index_code");
  const flag = String(row.is_pub);
  if (row.level !== level || !instrumentCodes.industry.test(symbol) || !["1", "0"].includes(flag))
    throw invalidTable();
  return { symbol, name: text(row, "industry_name"), market: "SW", level, published: flag === "1" };
}

const stocks: Source = {
  api: "stock_basic",
  key: "list_status",
  partitions: ["L", "D", "P", "G", "UN"],
  fields: ["ts_code", "name", "exchange", "list_status", "curr_type", "cnspell"],
  normalize: stock,
};
const indices: Source = {
  api: "index_basic",
  key: "market",
  partitions: ["SSE", "SZSE", "BSE", "CSI", "CNI", "MSCI", "CICC", "OTH"],
  fields: ["ts_code", "name", "market", "category"],
  normalize: index,
};
const levels: Source = {
  api: "index_classify",
  key: "level",
  partitions: ["L1", "L2", "L3"],
  extra: { src: "SW2021" },
  fields: ["index_code", "industry_name", "level", "is_pub"],
  normalize: industry,
};
const sources: Record<InstrumentKind, Source[]> = {
  stock: [stocks],
  index: [indices],
  industry: [levels, { ...indices, partitions: ["SW"] }],
};
const optionalPartitions = new Set(["P", "G", "UN", "MSCI", "CICC", "OTH"]);
const PAGE_SIZE = 1600; // Large master-data responses can exceed the gateway's read deadline.

async function readPage(source: Source, partition: string, offset: number, options: Options) {
  const params = { ...source.extra, [source.key]: partition, limit: PAGE_SIZE, offset };
  const request = () => requestTushareTable(source.api, params, source.fields, options, options.signal);
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof DataError) || error.details.code !== "transport_error") throw error;
    return request();
  }
}

async function readPartition(source: Source, partition: string, options: Options) {
  const items = new Map<string, Instrument>();
  const seen = new Set<string>();
  let offset = 0;
  for (;;) {
    const table = await readPage(source, partition, offset, options);
    const { records, more } = readTushareTable(table, source.fields);
    const before = seen.size;
    for (const row of records) {
      seen.add(text(row, source.fields[0]));
      const item = source.normalize(row, partition);
      if (item) items.set(item.symbol, item);
    }
    if ((records.length || more) && seen.size === before) {
      throw new DataError("unavailable", `Tushare 目录 ${partition} 分页未取得新记录`, {
        source: "Tushare",
      });
    }
    offset += records.length;
    if (!more && records.length < PAGE_SIZE) return items;
  }
}

export async function loadInstruments(
  kind: InstrumentKind,
  options: Options = {},
): Promise<InstrumentDirectory> {
  if (!Object.hasOwn(sources, kind))
    throw new DataError("invalid", "未知的证券目录类型", { source: "Tushare" });
  const bySymbol = new Map<string, Instrument>();
  const coverage: Record<string, number> = {};
  const warnings: string[] = [];
  for (const source of sources[kind]) {
    for (const partition of source.partitions) {
      const items = await readPartition(source, partition, options);
      coverage[partition] = items.size;
      if (!items.size && !optionalPartitions.has(partition))
        warnings.push(`Tushare 未返回 ${partition} 的可选记录`);
      for (const item of items.values()) {
        // Prefer current listings and SW2021 names/levels, retaining index_basic's additional fields.
        bySymbol.set(item.symbol, { ...item, ...bySymbol.get(item.symbol) });
      }
    }
  }
  if (!bySymbol.size) throw new DataError("no_data", "Tushare 未返回该类型的证券目录", { source: "Tushare" });
  return {
    kind,
    source: "Tushare",
    items: [...bySymbol.values()],
    coverage,
    ...(warnings.length ? { warnings } : {}),
  };
}

import { z } from "zod";
import { isCalendarDate } from "../contracts/dates.js";
import { TUSHARE_DATASETS, type TushareDataset } from "../data/ashares/catalog.js";
import { queryTushareDataset } from "../data/ashares/datasets.js";
import type { TushareOptions } from "../data/ashares/tushare.js";
import { referenceTo } from "./references.js";
import { defineTool } from "./tool.js";
import { roomIn, shownOf } from "./tool-text.js";

export const TUSHARE_TABLE = z.object({
  dataset: z.string(),
  label: z.string(),
  description: z.string(),
  source: z.string(),
  from: z.string(),
  asOf: z.string(),
  symbol: z.string().optional(),
  fields: z.array(z.string()),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
  matched: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

const datasetNames = Object.keys(TUSHARE_DATASETS) as TushareDataset[];
const datasetChoices = datasetNames.map((id) => `${id}=${TUSHARE_DATASETS[id].label}`).join("；");

/** A request's date is supplied by the research session, including when an agent is delegated the call. */
export function tushareDatasetTool(stock: string, asOf: string, options: TushareOptions = {}) {
  return defineTool({
    name: "tushare_dataset",
    description:
      "按研究截止日读取 Tushare A 股表格。选择与问题相关的数据集，引用返回的证据编号；日线蜡烛及其成交量使用 price_history。" +
      "字段按数据集原口径排列，null 表示缺失。权限或频率限制会返回工具错误。",
    kind: "data",
    parallelSafe: true,
    input: z.strictObject({
      dataset: z.enum(datasetNames).describe(datasetChoices),
      symbol: z.string().optional().describe("股票默认用研究标的；指数或行业指数须给出其自身完整代码。"),
      from: z
        .string()
        .refine(isCalendarDate)
        .optional()
        .describe("查询起始日 YYYY-MM-DD，截止日已由研究任务指定。"),
      limit: z.number().int().min(1).max(200).optional().describe("返回的最大行数（默认 50）"),
    }),
    output: TUSHARE_TABLE,
    label: ({ dataset, symbol }, result) =>
      [TUSHARE_DATASETS[dataset].label, result?.symbol ?? symbol].filter(Boolean).join(" "),
    async run({ dataset, symbol, from, limit }, { signal }) {
      const scope = TUSHARE_DATASETS[dataset].scope;
      const target = symbol ?? (scope === "stock" || scope === "market" ? stock : undefined);
      const result = await queryTushareDataset(
        {
          dataset,
          asOf,
          ...(target === undefined ? {} : { symbol: target }),
          ...(from === undefined ? {} : { from }),
          ...(limit === undefined ? {} : { limit }),
        },
        { ...options, signal },
      );
      return {
        payload: result,
        provenance: {
          source: result.source,
          subject: [result.symbol, result.label].filter(Boolean).join(" "),
          as_of: result.asOf,
        },
        summary: `${result.label} · 返回 ${result.rows.length} 行${result.truncated ? "（部分结果）" : ""}`,
      };
    },
    render(result, { id, room }) {
      const header = [
        result.description,
        `查询范围 ${result.from} 至 ${result.asOf}，返回 ${result.rows.length} 行${result.truncated ? "（部分结果）" : ""}。`,
        JSON.stringify(result.fields),
      ];
      const rows = result.rows.map((row) => JSON.stringify(row));
      return [...header, ...shownOf(rows, roomIn(room, header), id ? referenceTo(id, "rows") : undefined)];
    },
  });
}

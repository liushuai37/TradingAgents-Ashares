import { z } from "zod";
import { isCalendarDate } from "../contracts/dates.js";
import { defaultDatasetFrom } from "../data/ashares/catalog.js";
import { type ComparisonQuery, type ComparisonResult, queryComparison } from "../data/ashares/comparison.js";
import { COMPARISON } from "../data/ashares/comparison-contract.js";
import { referenceTo } from "./references.js";
import { defineTool, ToolRefusalError } from "./tool.js";
import { roomIn, shownOf } from "./tool-text.js";

const day = z.string().refine(isCalendarDate);

export function comparisonObservation(result: ComparisonResult): string {
  const { summary, industry, query } = result;
  return (
    `共同交易日区间 ${result.baseDate} 至 ${result.endDate}，${query.symbol} 区间涨跌幅 ${summary.stockPct.toFixed(2)}%，` +
    `${industry.name}（${industry.code}）${summary.industryPct.toFixed(2)}%，市场指数 ${query.benchmark} ${summary.benchmarkPct.toFixed(2)}%。` +
    `个股相对行业差额 ${summary.excessIndustryPp.toFixed(2)} 个百分点，相对市场差额 ${summary.excessBenchmarkPp.toFixed(2)} 个百分点。`
  );
}

type TaskScope = {
  symbol: string;
  date: string;
  mode: ComparisonQuery["mode"];
  comparison?: ComparisonResult;
};
const selection = z.strictObject({
  from: day.optional().describe("起始日 YYYY-MM-DD"),
  benchmark: z.string().optional().describe("市场指数代码，默认 000300.SH"),
  industry: z.string().optional().describe("申万指数代码；留空使用历史归属"),
});
/** The task owns symbol, mode and cutoff. An attachment also owns its interval and both benchmarks. */
async function resolveComparison(
  task: TaskScope,
  requested: z.output<typeof selection>,
  signal: AbortSignal,
) {
  if (task.comparison) {
    const locked = { ...task.comparison.query, industry: task.comparison.industry.code };
    for (const key of ["from", "benchmark", "industry"] as const) {
      if (requested[key] !== undefined && requested[key] !== locked[key])
        throw new ToolRefusalError("此任务已固定比较条件，请用空参数读取原始快照。");
    }
    return task.comparison;
  }
  return queryComparison(
    {
      mode: task.mode,
      symbol: task.symbol,
      asOf: task.date,
      from: requested.from ?? defaultDatasetFrom("daily", task.date),
      benchmark: requested.benchmark ?? "000300.SH",
      ...(requested.industry === undefined ? {} : { industry: requested.industry }),
    },
    { signal },
  );
}

export function comparisonTool(task: TaskScope) {
  return defineTool({
    name: "ashare_comparison",
    description: task.comparison
      ? "读取本任务已保存的个股、申万行业、市场指数对比快照。使用空参数，区间和基准由用户锁定。"
      : "对比研究股票、申万行业指数和市场基准的区间涨跌幅及超额百分点，按共同日期和股票复权因子计算。截止日使用研究日。",
    kind: "data",
    parallelSafe: true,
    input: selection,
    output: COMPARISON,
    label: (_, result) =>
      result
        ? `${result.query.symbol} · ${result.industry.code} · ${result.query.benchmark}`
        : `${task.symbol} 相对表现`,
    async run(requested, { signal }) {
      const result = await resolveComparison(task, requested, signal);
      return {
        payload: result,
        provenance: {
          source: result.source,
          subject: `${task.symbol} / ${result.industry.code} / ${result.query.benchmark}`,
          as_of: result.endDate,
        },
        summary: comparisonObservation(result),
      };
    },
    render(result, { room, id }) {
      const header = [
        comparisonObservation(result),
        `请求区间 ${result.query.from} 至 ${result.query.asOf}；来源 ${result.source}。`,
        ...result.notes,
        "日期，个股/行业/市场区间涨跌幅（%）；null 表示该序列当日缺失。",
      ];
      const rows = result.points.map((p) =>
        JSON.stringify([p.date, p.stockPct, p.industryPct, p.benchmarkPct]),
      );
      return [...header, ...shownOf(rows, roomIn(room, header), id ? referenceTo(id, "points") : undefined)];
    },
  });
}

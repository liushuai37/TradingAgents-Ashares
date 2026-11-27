import { z } from "zod";
import { isCalendarDate } from "../../contracts/dates.js";

const day = z.string().refine(isCalendarDate);
const value = z.number().nullable();
const query = z.object({
  mode: z.enum(["offline", "tushare"]),
  symbol: z.string(),
  from: day,
  asOf: day,
  benchmark: z.string(),
  industry: z.string().optional(),
});
const industry = z.object({
  code: z.string(),
  name: z.string(),
  selection: z.enum(["historical", "manual"]),
  membershipSource: z.literal("index_member_all").optional(),
  periods: z.array(z.object({ from: day, toExclusive: day.nullable() })).optional(),
});
const rawPoint = z.object({
  date: day,
  stockClose: value,
  adjFactor: value,
  industryClose: value,
  benchmarkClose: value,
});
const point = rawPoint.extend({ stockPct: value, industryPct: value, benchmarkPct: value });

export const COMPARISON = z.object({
  query,
  source: z.string(),
  industry,
  baseDate: day,
  endDate: day,
  points: z.array(point),
  summary: z.object({
    stockPct: z.number(),
    industryPct: z.number(),
    benchmarkPct: z.number(),
    excessIndustryPp: z.number(),
    excessBenchmarkPp: z.number(),
  }),
  notes: z.array(z.string()),
});

export type ComparisonQuery = z.output<typeof query>;
export type ComparisonIndustry = z.output<typeof industry>;
export type ComparisonRawPoint = z.output<typeof rawPoint>;
export type ComparisonPoint = z.output<typeof point>;
export type ComparisonResult = z.output<typeof COMPARISON>;

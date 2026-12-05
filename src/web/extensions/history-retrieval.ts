import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { afterTrigger } from "../../tools/automatic-trigger.js";
import { archiveDay, archiveId } from "./session-archive.js";

const timestamp = z.iso.datetime({ offset: true });
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const mode = z.enum(["offline", "tushare"]);
const outcome = z.enum(["profit", "loss", "flat", "abstained"]);
const shortText = z.string().trim().min(1).max(128);
const offset = z.int().nonnegative();
const facetCounts = z.object({ frameworks: offset, methods: offset, signals: offset, materials: offset });
const match = z.object({
  runId: archiveId,
  sessionId: archiveId,
  date: archiveDay,
  symbol: z.string(),
  mode,
  question: z.string(),
  createdAt: timestamp.nullable(),
  firstKnownAt: timestamp,
  reportKnownAt: timestamp.nullable(),
  reportAvailable: z.boolean(),
  frameworks: z.array(z.object({ frameworkId: z.string(), ruleVersion: z.string().nullable() })).max(8),
  methods: z.array(z.object({ methodId: z.string(), ruleVersion: z.string().nullable() })).max(8),
  materials: z.array(z.object({ id: z.string(), version: sha })).max(8),
  signals: z.array(z.object({ kind: z.string(), status: z.string() })).max(8),
  facetCounts,
  outcome: z
    .object({ kind: z.string(), asOf: archiveDay, recordedAt: timestamp, returnPct: z.number().nullable() })
    .nullable(),
});
const listing = z.object({
  knownAt: timestamp,
  offset,
  items: z.array(match).max(5),
  nextOffset: offset.nullable(),
});
const excerpts = z.object({
  runId: archiveId,
  sessionId: archiveId,
  knownAt: timestamp,
  reportExcerpt: z.string().max(1500).nullable(),
  sources: z
    .array(z.object({ ref: z.string(), kind: z.string(), label: z.string(), excerpt: z.string().max(512) }))
    .max(10),
  nextOffset: offset.nullable(),
});
const searchInput = z.strictObject({
  sessionId: archiveId.optional(),
  from: archiveDay.optional(),
  to: archiveDay.optional(),
  frameworkId: shortText.optional(),
  ruleVersion: shortText.optional(),
  materialId: shortText.optional(),
  materialVersion: sha.optional(),
  signalKind: z
    .enum(["B1", "B2", "B3", "S1", "S2", "S3", "turtleEntry", "turtleAdd", "turtleExit", "dragonListing", "sectorTopEntry", "sectorTopExit"])
    .optional(),
  outcome: outcome.optional(),
  minReturnPct: z.number().optional(),
  maxReturnPct: z.number().optional(),
  offset: offset.optional(),
  limit: z.int().min(1).max(5).optional(),
});
const readInput = z.strictObject({
  runId: archiveId,
  offset: offset.optional(),
  limit: z.int().min(1).max(10).optional(),
});
export const historyTools = {
  search_research_history: {
    description:
      "按需检索同股、同账户模式且本轮已知的历史研究，可按期间、框架、版本、信号和交易结果筛选，返回可读的运行编号。",
    output: listing,
  },
  read_research_history: {
    description:
      "读取本次检索已命中的历史运行的报告摘录和分页来源。引用本次工具证据编号，并注明原研究日期及来源。",
    output: excerpts.extend({
      date: archiveDay,
      symbol: z.string(),
      mode,
      offset,
      firstKnownAt: timestamp,
      reportKnownAt: timestamp.nullable(),
    }),
  },
};
export const historyInstruction =
  "需要比较历史判断时，先用 search_research_history，再用 read_research_history 读取命中的报告和来源。历史判断须注明原研究日期并引用本轮工具生成的证据编号。";
export type HistoryScope = { symbol: string; mode: "offline" | "tushare" };

/** Keep each model step bounded even when a matching run archived many source records. */
function pageText(header: string, rows: string[], start: number, next: number | null, room: number) {
  const budget = Math.min(room, 6000);
  const lines = [header];
  let used = header.length + 1;
  let shown = 0;
  for (const row of rows) {
    if (used + row.length + 50 > budget) break;
    lines.push(row);
    used += row.length + 1;
    shown++;
  }
  const resume = shown < rows.length ? start + shown : next;
  if (resume !== null) lines.push(`还有记录，可从 offset=${resume} 续读。`);
  return [lines.join("\n").slice(0, Math.max(0, budget))];
}

export function renderHistorySearch(value: unknown, { room }: { room: number }) {
  const page = listing.parse(value);
  const rows = page.items.map((r) => {
    const counts = r.facetCounts;
    const result = r.outcome
      ? `；复盘 ${r.outcome.kind}，收益率 ${r.outcome.returnPct === null ? "未核实" : `${r.outcome.returnPct}%`}`
      : "";
    const frameworks = r.frameworks.map((f) => f.frameworkId.slice(0, 64)).join("、");
    return (
      `${r.date} ${r.symbol} ${r.mode} · runId=${r.runId} · sessionId=${r.sessionId} · ${r.question.slice(0, 160)}` +
      ` · ${r.reportAvailable ? "有报告" : "暂无可见报告"}；框架 ${counts.frameworks}（${frameworks}），算法 ${counts.methods}，信号 ${counts.signals}，资料 ${counts.materials}${result}。`
    );
  });
  return pageText(
    `本轮知识截止 ${page.knownAt}，本页命中 ${rows.length} 条。详情按 runId 读取。`,
    rows,
    page.offset,
    page.nextOffset,
    room,
  );
}

export function renderHistoryRead(value: unknown, { room }: { room: number }) {
  const page = historyTools.read_research_history.output.parse(value);
  const header =
    `${page.date} ${page.symbol} ${page.mode} · runId=${page.runId} · sessionId=${page.sessionId}\n` +
    `原报告摘录：${page.reportExcerpt ?? "该时点无可见报告"}`;
  return pageText(
    header,
    page.sources.map((s) => `${s.kind} · ${s.ref} · ${s.label.slice(0, 128)}：${s.excerpt}`),
    page.offset,
    page.nextOffset,
    room,
  );
}

export function registerHistory(
  server: McpServer,
  origin: URL,
  scope: HistoryScope & {
    sessionId: string;
    anchor: string;
    asOf: string;
  },
  lease: string,
  readJson: (response: Response) => Promise<unknown>,
) {
  const matches = new Map<string, z.infer<typeof match>>();
  let horizon: string | undefined;
  const annotations = { readOnlyHint: true, openWorldHint: false };
  const base = `/api/research/sessions/${scope.sessionId}/runs/${scope.anchor}/history/`;
  async function post(path: string, input: object, signal: AbortSignal) {
    const response = await fetch(new URL(base + path, origin), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Research-Run-Lease": lease },
      body: JSON.stringify(input),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`历史检索请求未获受理（HTTP ${response.status}）。`);
    }
    return readJson(response);
  }
  function reply<T extends Record<string, unknown>>(value: T) {
    return { structuredContent: value, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
  }
  server.registerTool(
    "search_research_history",
    {
      description: historyTools.search_research_history.description,
      inputSchema: searchInput,
      outputSchema: listing,
      annotations,
    },
    async (args, { signal }) => {
      if ((args.from && args.from > (args.to ?? scope.asOf)) || (args.to && args.to > scope.asOf))
        throw new Error("历史检索日期超出本轮范围。");
      const page = listing.parse(await post("search", { ...args, limit: args.limit ?? 3 }, signal));
      if (
        (horizon && horizon !== page.knownAt) ||
        page.items.some(
          (row) =>
            row.runId === scope.anchor ||
            row.symbol !== scope.symbol ||
            row.mode !== scope.mode ||
            row.date > (args.to ?? scope.asOf) ||
            (args.from && row.date < args.from) ||
            (args.sessionId && row.sessionId !== args.sessionId) ||
            afterTrigger(row.firstKnownAt, page.knownAt) ||
            (row.createdAt && afterTrigger(row.createdAt, page.knownAt)) ||
            row.reportAvailable !== Boolean(row.reportKnownAt) ||
            (row.reportKnownAt && afterTrigger(row.reportKnownAt, page.knownAt)) ||
            (row.outcome &&
              (row.outcome.asOf > scope.asOf || afterTrigger(row.outcome.recordedAt, page.knownAt))),
        )
      )
        throw new Error("历史检索响应超出本轮范围。");
      horizon = page.knownAt;
      for (const item of page.items) matches.set(item.runId, item);
      return reply(page);
    },
  );
  server.registerTool(
    "read_research_history",
    {
      description: historyTools.read_research_history.description,
      inputSchema: readInput,
      outputSchema: historyTools.read_research_history.output,
      annotations,
    },
    async (args, { signal }) => {
      const item = matches.get(args.runId);
      if (!item) throw new Error("请先检索本轮可读的历史运行。");
      const page = excerpts.parse(await post("read", { ...args, limit: args.limit ?? 5 }, signal));
      if (
        page.runId !== item.runId ||
        page.sessionId !== item.sessionId ||
        page.knownAt !== horizon ||
        (!item.reportAvailable && page.reportExcerpt !== null)
      )
        throw new Error("历史摘录与已命中的运行不一致。");
      return reply({
        ...page,
        date: item.date,
        symbol: item.symbol,
        mode: item.mode,
        firstKnownAt: item.firstKnownAt,
        reportKnownAt: item.reportKnownAt,
        offset: args.offset ?? 0,
      });
    },
  );
}

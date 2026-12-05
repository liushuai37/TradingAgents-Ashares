/** Local stdio entry point for research-framework queries. The console owns all computation. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { afterTrigger } from "../../tools/automatic-trigger.js";

const server = new McpServer({ name: "ashares-research-frameworks", version: "1.0.0" });
const origin = new URL(process.env.RESEARCH_CONSOLE_URL ?? "http://127.0.0.1:8000");
if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) {
  throw new Error("RESEARCH_CONSOLE_URL must be an HTTP console address without credentials or query parameters.");
}
const base = new URL("/api/research/frameworks", origin);
const framework = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const symbol = z.string().regex(/^(?:[0-9]{6}\.(?:SH|SZ|BJ)|T[0-9]{6}\.SH)$/);
const stateId = z.string().regex(/^[0-9a-f]{64}$/);
const day = z.iso.date();
const knownAt = z.iso.datetime({offset:true}).optional();
const observation = { framework, stateId, asOf: day, knownAt };
function knowledge(frameworkId: string, cutoff?: string): Record<string,string> {
  if (!cutoff) return {};
  if (!["dragon-tiger","sector-rotation"].includes(frameworkId)) throw new Error("所选框架不支持按回执取得时点查询。");
  return { knownAt: cutoff };
}
function checkKnowledge(row: Record<string,unknown>, cutoff?: string) {
  if (cutoff && [row.availableAt, row.sourceRetrievedAt].some(at => typeof at !== "string" || afterTrigger(at,cutoff)))
    throw new Error("框架回执不属于所选知识时点。");
}
const annotations = { readOnlyHint: true, openWorldHint: false };
const descriptor = z.looseObject({ id: framework, name: z.string(), operations: z.array(z.string()) });
const identity = { stateId, symbol, asOf: day, t0: day, dataVersion: z.string(), ruleVersion: z.string() };
const stateList = z.object({ states: z.array(z.looseObject(identity)) });
const stateSummary = z.looseObject({ ...identity, summary: z.record(z.string(), z.json()) });
const eventPage = z.looseObject({
  stateId, asOf: day, events: z.array(z.looseObject({ day })), nextAfter: day.nullable(),
});

async function read<S extends z.ZodObject>(
  schema: S, path: string, params: Record<string, string>, signal: AbortSignal, root = base,
) {
  const url = new URL(root);
  url.pathname += path;
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    headers: { Accept: "application/json" }, redirect: "error",
  });
  if (!response.ok) throw new Error(`研究框架查询失败（HTTP ${response.status}）。`);
  const value = schema.parse(await response.json());
  return { structuredContent: value, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

const catalog = z.object({ frameworks: z.array(descriptor) });
const studySummary = z.object({
  resultId:stateId, runId:stateId, symbol, from:day, to:day, observedThrough:day, horizon:z.int(),
  counts:z.object({observed:z.int(),pending:z.int(),missing:z.int()}),meanAdjustedReturnPct:z.number().nullable(),
  version:z.string(),ruleVersion:z.string(),dataVersion:stateId,retrievedAt:z.iso.datetime({offset:true}),
  recordedAt:z.iso.datetime({offset:true}),availability:z.literal("historical-reconstruction"),
  audit:z.array(z.object({date:day,inputBars:z.int(),confirmedStrokes:z.int(),digest:stateId})).max(2),
});
server.registerTool("query_archive_backtest", {
  description:"按已保存的结果编号读取历史检验的覆盖、版本和前缀复算。观察日和知识时间共同限制可见性。",
  inputSchema:z.strictObject({resultId:stateId,asOf:day,knownAt:z.iso.datetime({offset:true})}),
  outputSchema:studySummary,annotations,
}, async ({resultId,asOf,knownAt},{signal}) => {
  const response=await read(studySummary,"/"+resultId+"/summary",{asOf,knownAt},signal,new URL("/api/research/backtests",origin));
  if(response.structuredContent.resultId!==resultId || response.structuredContent.observedThrough>asOf ||
      afterTrigger(response.structuredContent.recordedAt,knownAt)) throw new Error("检验摘要不属于所选版本或时间。");
  return response;
});
server.registerTool("list_research_frameworks", {
  description: "列出本服务已注册的研究框架和实际支持的操作。",
  inputSchema: z.strictObject({}), outputSchema: catalog, annotations,
}, (_, { signal }) => read(catalog, "", {}, signal));

server.registerTool("list_framework_states", {
  description: "按股票列出已发布的研究状态、T0、版本与观察范围，取得后续查询所需的 stateId。",
  inputSchema: z.strictObject({ framework, symbol, knownAt }), outputSchema: stateList, annotations,
}, async (args, { signal }) => {
  const result = await read(stateList, `/${args.framework}/states`, { symbol: args.symbol, ...knowledge(args.framework,args.knownAt) }, signal);
  for (const row of result.structuredContent.states) {
    if (row.symbol !== args.symbol || (row.frameworkId !== undefined && row.frameworkId !== args.framework))
      throw new Error("返回的股票或框架不符合查询条件。");
    checkKnowledge(row,args.knownAt);
  }
  return result;
});

server.registerTool("query_framework_state", {
  description: "按状态编号和观察日读取冻结摘要。海龟含通道与单位，龙虎榜含披露原因和席位覆盖，板块轮动含当日历史行业归属、排名与相对收益。龙虎榜和轮动可用 knownAt 限定知识时点，replay 回放该日。",
  inputSchema: z.strictObject({ ...observation, replay: z.boolean().optional() }), outputSchema: stateSummary, annotations,
}, async (args, { signal }) => {
  if(args.replay && !["dragon-tiger","sector-rotation"].includes(args.framework)) throw new Error("所选框架不支持此回执回放查询。");
  const path = `/${args.framework}/states/${args.stateId}` + (args.replay ? "/replay" : "");
  const result = await read(stateSummary, path, { asOf: args.asOf, ...knowledge(args.framework,args.knownAt) }, signal);
  const { snapshot, ...state } = result.structuredContent;
  checkKnowledge(state,args.knownAt);
  if (state.stateId !== args.stateId || state.asOf > args.asOf ||
      (state.frameworkId !== undefined && state.frameworkId !== args.framework)) throw new Error("框架观察版本或日期超出查询范围。");
  return { structuredContent: state, content: [{type: "text", text: JSON.stringify(state)}] };
});

server.registerTool("query_framework_events", {
  description: "按交易日分页读取缠论结构、海龟、龙虎榜或行业进出前五信号的新增、修订和撤回记录。after 为上一页末日。",
  inputSchema: z.strictObject({ ...observation, after: day.optional(), limit: z.int().min(1).max(100).optional() }),
  outputSchema: eventPage, annotations,
}, async (args, { signal }) => {
  const params: Record<string, string> = { asOf: args.asOf, ...knowledge(args.framework,args.knownAt) };
  if (args.after) params.after = args.after;
  if (args.limit !== undefined) params.limit = String(args.limit);
  const result = await read(eventPage, `/${args.framework}/states/${args.stateId}/events`, params, signal);
  const page = result.structuredContent;
  checkKnowledge(page,args.knownAt);
  if (page.stateId !== args.stateId || page.asOf > args.asOf ||
      (page.frameworkId !== undefined && page.frameworkId !== args.framework) ||
      page.events.some((e) => e.day > page.asOf || (args.after !== undefined && e.day <= args.after))) {
    throw new Error("框架事件版本或日期超出查询范围。");
  }
  return result;
});
const auditKind = z.enum(["equal", "changed", "strictOnly", "libraryOnly"]);
const auditLayer = z.enum(["merged", "fractals", "strokes", "segments", "centers", "moves", "strokeCenters", "strokeMoves"]);
const auditFilter = z.strictObject({ layer: auditLayer, kind: auditKind.optional(), from: day.optional(), to: day.optional(),
  offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(100).optional() });
const auditObject = z.looseObject({ id: z.string(), start: day, end: day, level: z.int(), status: z.string() });
const audit = z.looseObject({ ...identity, auditVersion: z.string(),
  layers: z.array(z.looseObject({ layer: z.string(), comparison: z.string() })).optional(),
  items: z.array(z.object({ kind: auditKind, strict: auditObject.nullable(), library: auditObject.nullable(),
    matchedBy: z.array(z.string()), differences: z.array(z.string()) })).optional(),
});
server.registerTool("query_framework_audit", {
  description: "在同一冻结行情与观察日校勘两套缠论规则。默认返回各层摘要。objects 按层、类别和与结构相交的日期分页，保留计算起点 T0。翻页时传回摘要的 libraryVersion（rules.library）、inputDigest（input.digest）、auditVersion 和下一页 offset。",
  inputSchema: z.strictObject({ stateId, asOf: day, limit: z.int().min(1).max(10).optional(),
    libraryVersion: z.string().min(1).max(64).optional(), inputDigest: stateId.optional(),
    auditVersion: z.string().min(1).max(64).optional(), objects: auditFilter.optional() }),
  outputSchema: audit, annotations,
}, async (args, {signal}) => {
  const path = `/chanlun/states/${args.stateId}/audit`;
  const filter = args.objects;
  const params: Record<string, string> = {asOf: args.asOf};
  if (args.libraryVersion) params.libraryVersion = args.libraryVersion;
  if (filter) {
    for (const [key, value] of Object.entries(filter)) if (value !== undefined) params[key] = String(value);
  } else params.limit = String(args.limit ?? 3);
  const result = await read(audit, filter ? path + "/objects" : path, params, signal);
  const value = result.structuredContent;
  if (args.libraryVersion && z.object({library: z.string()}).parse(value.rules).library !== args.libraryVersion)
    throw new Error("返回的资料库规则与指定版本不一致。");
  if ((args.auditVersion && args.auditVersion !== value.auditVersion) ||
      (args.inputDigest && z.object({digest: stateId}).parse(value.input).digest !== args.inputDigest))
    throw new Error("校勘版本或冻结行情摘要与指定值不一致。");
  if (value.stateId !== args.stateId || value.asOf !== args.asOf || (filter
    ? (!value.items || value.layer !== filter.layer || value.kind !== (filter.kind ?? null) ||
      value.from !== (filter.from ?? null) || value.to !== (filter.to ?? null) || value.offset !== (filter.offset ?? 0))
    : !value.layers)) throw new Error("校勘结果与要求的观察或对象范围不符。");
  return result;
});
await server.connect(new StdioServerTransport());

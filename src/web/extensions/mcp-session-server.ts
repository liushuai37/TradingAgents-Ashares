/** The supervisor fixes the session, anchor Run and maximum research date before this process starts. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { afterTrigger, validateTrigger } from "../../tools/automatic-trigger.js";
import { registerHistory } from "./history-retrieval.js";
import { registerRiskReader, riskDraftInput } from "./position-risk.js";
import { registerExitReaders, exitDraftInput } from "./dynamic-exit.js";
import { registerDisclosureReader } from "./position-disclosures.js";
import { registerAnnouncementReader } from "./position-announcements.js";
import { checkDistribution, distributionInput, registerDistributionReaders } from "./broker-distributions.js";
import {
  archiveDay,
  archiveId,
  archiveScope,
  archiveTools,
  editMaterialDescription,
  editMaterialReceipt,
  proposalReceipt,
  proposalTools,
} from "./session-archive.js";

const scope = archiveScope(process.env);
const origin = new URL(process.env.RESEARCH_CONSOLE_URL ?? "http://127.0.0.1:8000");
if (
  !["http:", "https:"].includes(origin.protocol) ||
  origin.username ||
  origin.password ||
  origin.search ||
  origin.hash
) {
  throw new Error(
    "RESEARCH_CONSOLE_URL must be an HTTP console address without credentials or query parameters.",
  );
}
const base = `/api/research/sessions/${scope.sessionId}/archive/${scope.anchor}`;
const server = new McpServer({ name: "ashares-session-archive", version: "1.0.0" });
const annotations = { readOnlyHint: true, openWorldHint: false };
const dateInput = { asOf: archiveDay.optional() };
const paging = { offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(20).optional() };
const pageInput = z.strictObject({ ...dateInput, ...paging, runId: archiveId });
const materialId = z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/);

async function boundedJson(response: Response, maxBytes = 64 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("会话归档响应为空。");
  let size = 0;
  let body = "";
  const decoder = new TextDecoder();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("会话归档响应超出单页限制，请缩小 limit。");
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

async function read(
  name: keyof typeof archiveTools,
  path: string,
  signal: AbortSignal,
  input: {
    asOf?: string | undefined;
    offset?: number | undefined;
    limit?: number | undefined;
    runId?: string | undefined;
    materialId?: string | undefined;
    tradeId?: string | undefined;
    includeVoided?: boolean | undefined;
  },
) {
  const asOf = input.asOf ?? scope.asOf;
  if (asOf > scope.asOf) throw new Error("查询日期超过本轮研究截止日。");
  if (name === "query_automatic_trigger" && asOf !== scope.asOf) throw new Error("触发证据固定在本轮的观察日。");
  const url = new URL(base + path, origin);
  url.searchParams.set("asOf", asOf);
  if (name === "query_skill") {
    if (input.runId) url.searchParams.set("runId",input.runId);
    if (input.materialId) url.searchParams.set("materialId",input.materialId);
  }
  if (name === "query_trades") {
    if (input.tradeId) url.searchParams.set("tradeId", input.tradeId);
    if (input.includeVoided) url.searchParams.set("includeVoided", "true");
  }
  if (name !== "query_session" && name !== "query_automatic_trigger") {
    url.searchParams.set("offset", String(input.offset ?? 0));
    url.searchParams.set("limit", String(input.limit ?? 5));
  }
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`会话归档查询失败（HTTP ${response.status}）。`);
  }
  const value = archiveTools[name].output.parse(await boundedJson(response, name === "query_trades" ? 256 * 1024 : undefined));
  if ("tradeId" in value) {
    const wrongPage = value.tradeId !== (input.tradeId ?? null) ||
      (process.env.RESEARCH_HISTORY_SYMBOL && value.symbol !== process.env.RESEARCH_HISTORY_SYMBOL);
    const outside = value.items.some(row => {
      if (row.symbol !== value.symbol || row.date > asOf) return true;
      if (input.tradeId && row.id !== input.tradeId) return true;
      if (!input.tradeId && (row.status === "superseded" || (row.status === "voided" && !input.includeVoided))) return true;
      if (row.revision > 1 && !row.correctedAt) return true;
      return [row.versionKnownAt, row.actualAt, row.recordedAt, row.correctedAt]
        .some(at => at && afterTrigger(at, value.knownAt));
    });
    if (wrongPage || outside) throw new Error("成交版本与本轮会话或已知时点不符。");
  }
  if ("records" in value && (value.anchorRunId !== scope.anchor || value.records.some(row =>
      (row.asOf ?? row.researchAsOf ?? "") > asOf || afterTrigger(row.recordedAt, value.knownAt))))
    throw new Error("复盘记录超出本轮研究时点。");
  if ("targetRunId" in value && (value.anchorRunId !== scope.anchor || value.targetRunId !== (input.runId ?? scope.anchor) ||
      value.date > asOf || value.materialId !== (input.materialId ?? null) ||
      (input.materialId ? value.materials.length !== 1 || value.materials[0]?.id !== input.materialId || value.text === null
                        : value.text !== null))) throw new Error("资料归档与指定运行或文件不符。");
  if ("trigger" in value) {
    if (value.anchorRunId !== scope.anchor || (value.coverage === "captured") !== Boolean(value.trigger) ||
        (value.trigger && value.trigger.signal.tradeDate !== asOf)) throw new Error("归档响应与当前运行不符。");
    if (value.trigger) validateTrigger(value.trigger);
  }
  if (
    value.sessionId !== scope.sessionId ||
    value.asOf !== asOf ||
    ("runId" in value &&
      (value.runId !== input.runId || value.date > asOf || value.runId === scope.anchor)) ||
    ("runs" in value && value.runs.some((run) => run.date > asOf || run.runId === scope.anchor))
  ) {
    throw new Error("归档响应与当前会话或观察日不符。");
  }
  return { structuredContent: value, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

server.registerTool(
  "query_skill",
  { description:archiveTools.query_skill.description,
    inputSchema:z.strictObject({...dateInput,...paging,runId:archiveId.optional(),
      materialId:materialId.optional()}),
    outputSchema:archiveTools.query_skill.output, annotations },
  (args, {signal}) => read("query_skill", "/materials", signal, args),
);

server.registerTool(
  "query_automatic_trigger",
  { description: archiveTools.query_automatic_trigger.description, inputSchema: z.strictObject(dateInput),
    outputSchema: archiveTools.query_automatic_trigger.output, annotations },
  (args, { signal }) => read("query_automatic_trigger", "/trigger", signal, args),
);

server.registerTool(
  "query_session",
  {
    description: archiveTools.query_session.description,
    inputSchema: z.strictObject(dateInput),
    outputSchema: archiveTools.query_session.output,
    annotations,
  },
  (args, { signal }) => read("query_session", "", signal, args),
);

server.registerTool(
  "query_session_history",
  {
    description: archiveTools.query_session_history.description,
    inputSchema: z.strictObject({ ...dateInput, ...paging }),
    outputSchema: archiveTools.query_session_history.output,
    annotations,
  },
  (args, { signal }) => read("query_session_history", "/history", signal, args),
);

server.registerTool("query_trades", {
  description: archiveTools.query_trades.description,
  inputSchema: z.strictObject({ ...dateInput, ...paging, tradeId: archiveId.optional(), includeVoided: z.boolean().optional() }),
  outputSchema: archiveTools.query_trades.output, annotations,
}, (args, {signal}) => read("query_trades", "/trades", signal, args));

for (const [name, resource] of [
  ["query_reports", "report"],
  ["query_evidence", "evidence"],
] as const) {
  server.registerTool(
    name,
    {
      description: archiveTools[name].description,
      inputSchema: pageInput,
      outputSchema: archiveTools[name].output,
      annotations,
    },
    (args, { signal }) => read(name, `/runs/${args.runId}/${resource}`, signal, args),
  );
}
for (const [name, resource] of [
  ["query_cockpit_snapshot", "cockpit"],
  ["query_positions", "positions"],
  ["query_account_assets", "account-assets"],
  ["query_monitor_status", "monitor-status"],
  ["query_cycle_records", "cycle"],
] as const) {
  server.registerTool(
    name,
    {
      description: archiveTools[name].description,
      inputSchema: z.strictObject({ ...dateInput, ...paging }),
      outputSchema: archiveTools[name].output,
      annotations,
    },
    (args, { signal }) => read(name, `/${resource}`, signal, args),
  );
}
const lease = process.env.RESEARCH_PROPOSAL_LEASE;
const historySymbol = process.env.RESEARCH_HISTORY_SYMBOL;
const historyMode = process.env.RESEARCH_HISTORY_MODE;
if (lease && historySymbol && (historyMode === "offline" || historyMode === "tushare")) {
  registerHistory(server, origin, { ...scope, symbol: historySymbol, mode: historyMode }, lease, (response) =>
    boundedJson(response, 256 * 1024),
  );
}
if (lease && process.env.RESEARCH_HISTORY_ONLY !== "1") {
  registerRiskReader(server, origin, scope, lease, boundedJson);
  registerExitReaders(server, origin, { ...scope, ...(historyMode ? {mode:historyMode}:{}),
    ...(historySymbol ? {symbol:historySymbol}:{}) }, lease, boundedJson);
  const positionScope = { ...scope, ...(historyMode ? {mode:historyMode}:{}), ...(historySymbol ? {symbol:historySymbol}:{}) };
  registerDistributionReaders(server, origin, positionScope, lease, response => boundedJson(response, 256 * 1024));
  for (const register of [registerDisclosureReader, registerAnnouncementReader])
    register(server, origin, positionScope, lease, response => boundedJson(response, 256 * 1024));
  server.registerTool("update_skill_text", {
    description:editMaterialDescription, outputSchema:editMaterialReceipt,
    inputSchema:z.strictObject({materialId,
      baseVersion:z.string().regex(/^[a-f0-9]{64}$/), content:z.string().min(1).max(32768), reason:z.string().trim().min(1).max(800)}),
    annotations:{readOnlyHint:false, destructiveHint:false, idempotentHint:true, openWorldHint:false},
  }, async (args, {signal}) => {
    const response = await fetch(new URL(base + "/material-proposals", origin), {
      method:"POST", headers:{"Content-Type":"application/json", "X-Research-Run-Lease":lease},
      body:JSON.stringify(args), redirect:"error", signal:AbortSignal.any([signal,AbortSignal.timeout(8000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`资料修改草稿未被受理（HTTP ${response.status}）。`);
    }
    const receipt=editMaterialReceipt.parse(await boundedJson(response));
    if (receipt.sessionId !== scope.sessionId || receipt.materialId !== args.materialId || receipt.baseVersion !== args.baseVersion)
      throw new Error("资料修改回执与本次提案不符。");
    return {structuredContent:receipt, content:[{type:"text" as const, text:JSON.stringify(receipt)}]};
  });
  const money = z.string().regex(/^\d{1,14}(?:\.\d{1,2})?$/);
  const note = z.string().trim().min(1).max(2000);
  const execution = {
    date: archiveDay,
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/),
    side: z.enum(["buy", "sell"]),
    quantity: z.int().min(1).max(1_000_000_000),
    price: z.string().regex(/^\d{1,13}(?:\.\d{1,4})?$/),
    fees: money,
    judgment: z.string().trim().max(2000).optional(),
  };
  const correction = {
    tradeId: archiveId,
    expectedRevision: z.int().positive(),
    reason: note,
    replacement: z.strictObject(execution).nullable(),
  };
  const schemas = {
    set_dynamic_exit: exitDraftInput,
    set_stop_loss: riskDraftInput,
    set_take_profit: riskDraftInput,
    record_decision: z.strictObject({runId: archiveId.optional(), action: z.enum(["trade","abstain"]), reason: note}),
    record_review: z.strictObject({
      decisionId: archiveId, asOf: archiveDay, followupRunId: archiveId.optional(), summary: note,
      issues: z.strictObject({algorithm: note, rule: note, analysis: note, execution: note}),
      suggestions: z.array(note).max(20).optional(),
    }),
    close_research_cycle: z.strictObject({reviewId: archiveId, reason: note}),
    correct_trade: z.strictObject(correction),
    record_distribution: distributionInput,
    record_trade: z.strictObject({
      ...execution,
      strategy: z.string().trim().min(1).max(80),
    }),
    record_cash_flow: z.strictObject({
      date: archiveDay,
      kind: z.enum(["opening", "deposit", "withdrawal"]),
      amount: money,
      note: z.string().trim().min(1).max(500),
    }),
  };
  for (const name of Object.keys(schemas) as (keyof typeof schemas)[]) {
    const cycle = name === "record_decision" || name === "record_review" || name === "close_research_cycle";
    server.registerTool(
      name,
      {
        description: proposalTools[name],
        inputSchema: schemas[name],
        outputSchema: proposalReceipt,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args: z.infer<(typeof schemas)[keyof typeof schemas]>, { signal }: { signal: AbortSignal }) => {
        if (("date" in args && args.date > scope.asOf) || ("asOf" in args && args.asOf > scope.asOf) ||
            ("replacement" in args && args.replacement && args.replacement.date > scope.asOf) ||
            ("creditDate" in args && args.creditDate > scope.asOf))
          throw new Error("业务日期晚于本轮研究截止日。");
        const path = cycle ? "/cycle/proposals/" : "/proposals/";
        const response = await fetch(new URL(base + path + name, origin), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Research-Run-Lease": lease },
          body: JSON.stringify(args),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`提案未被受理（HTTP ${response.status}）。`);
        }
        const raw = await boundedJson(response, name === "record_distribution" ? 256 * 1024 : undefined);
        const receipt = proposalReceipt.parse(raw);
        if (receipt.sessionId !== scope.sessionId || receipt.operation !== name)
          throw new Error("提案回执与会话不符。");
        if ("creditDate" in args) checkDistribution(raw.payload, args, positionScope);
        if ("replacement" in args) {
          const booked = z.object({ ...correction, replacement: z.object(execution).nullable(),
            mode: z.enum(["tushare", "offline"]), symbol: z.string() }).parse(raw.payload);
          const sent = args.replacement, got = booked.replacement;
          if (booked.tradeId !== args.tradeId || booked.expectedRevision !== args.expectedRevision ||
              booked.reason !== args.reason || (historySymbol && booked.symbol !== historySymbol) ||
              (historyMode && booked.mode !== historyMode) || Boolean(sent) !== Boolean(got) ||
              (sent && got && (sent.date !== got.date || sent.time.padEnd(8, ":00") !== got.time.padEnd(8, ":00") ||
                sent.side !== got.side || sent.quantity !== got.quantity || Number(sent.price) !== Number(got.price) ||
                Number(sent.fees) !== Number(got.fees) || (sent.judgment !== undefined && sent.judgment !== got.judgment))))
            throw new Error("成交更正回执与提交内容不符。");
        }
        return {
          structuredContent: receipt,
          content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
        };
      },
    );
  }
}
await server.connect(new StdioServerTransport());

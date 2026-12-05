/** The supervisor fixes the session, anchor Run and maximum research date before this process starts. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { validateTrigger } from "../../tools/automatic-trigger.js";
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

async function boundedJson(response: Response) {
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
      if (size > 64 * 1024) {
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
  const value = archiveTools[name].output.parse(await boundedJson(response));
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
  ["query_trades", "trades"],
  ["query_monitor_status", "monitor-status"],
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
if (lease) {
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
  const schemas = {
    record_trade: z.strictObject({
      date: archiveDay,
      time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/),
      side: z.enum(["buy", "sell"]),
      quantity: z.int().min(1).max(1_000_000_000),
      price: z.string().regex(/^\d{1,13}(?:\.\d{1,4})?$/),
      fees: money,
      strategy: z.string().trim().min(1).max(80),
      judgment: z.string().trim().max(2000).optional(),
    }),
    record_cash_flow: z.strictObject({
      date: archiveDay,
      kind: z.enum(["opening", "deposit", "withdrawal"]),
      amount: money,
      note: z.string().trim().min(1).max(500),
    }),
  };
  for (const name of ["record_trade", "record_cash_flow"] as const) {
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
        if (args.date > scope.asOf) throw new Error("业务日期晚于本轮研究截止日。");
        const response = await fetch(new URL(`${base}/proposals/${name}`, origin), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Research-Run-Lease": lease },
          body: JSON.stringify(args),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`账务提案未被受理（HTTP ${response.status}）。`);
        }
        const receipt = proposalReceipt.parse(await boundedJson(response));
        if (receipt.sessionId !== scope.sessionId || receipt.operation !== name)
          throw new Error("提案回执与会话不符。");
        return {
          structuredContent: receipt,
          content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
        };
      },
    );
  }
}
await server.connect(new StdioServerTransport());

import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ListToolsResultSchema, type Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import { defineTool, type Tool } from "../../tools/tool.js";
import { priceMethodSchema } from "./mcp-method.js";
import { riskReader } from "./position-risk.js";
import { dynamicExitTools } from "./dynamic-exit.js";
import { disclosureReader } from "./position-disclosures.js";
import { announcementReader } from "./position-announcements.js";
import { distributionReaders } from "./broker-distributions.js";
import { historyTools, renderHistoryRead, renderHistorySearch, type HistoryScope } from "./history-retrieval.js";
import { archiveScope, archiveTools, editMaterialDescription, editMaterialReceipt, proposalReceipt, proposalTools } from "./session-archive.js";

/** A workflow declares its trusted names and output contracts in code. Discovery adds no other tools. */
export type ReadOnlyMcpBinding = {
  remote: string;
  name: string;
  description: string;
  source: string;
  output: z.ZodObject;
};

function concreteSchema(schema: McpTool["inputSchema"]) {
  // MCP declares optional members as possibly undefined. Give Zod a JSON Schema with concrete members.
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(schema.properties ?? {}).map(([name, property]) => [name, { ...property }]),
    ),
    required: schema.required ?? [],
  };
}

type SessionBinding = ReadOnlyMcpBinding & { draft?: true };

function adapt(client: Client, descriptor: McpTool, binding: SessionBinding): Tool {
  if (binding.draft) {
    if (
      descriptor.annotations?.readOnlyHint !== false ||
      descriptor.annotations.destructiveHint !== false ||
      descriptor.annotations.idempotentHint !== true ||
      !descriptor.outputSchema
    ) {
      throw new Error("账务提案 MCP 必须声明幂等、待人工核对的写入契约。");
    }
  } else if (descriptor.annotations?.readOnlyHint !== true || !descriptor.outputSchema)
    throw new Error(`MCP 工具 ${binding.remote} 需要声明只读和结构化输出。`);
  if (descriptor.execution?.taskSupport === "required")
    throw new Error("此工作流需要可直接返回结果的 MCP 工具。");
  const advertisedInput = concreteSchema(descriptor.inputSchema);
  const input = z.fromJSONSchema(advertisedInput);
  const validator = new AjvJsonSchemaValidator();
  const validateInput = validator.getValidator<Record<string, unknown>>(advertisedInput);
  const validateOutput = validator.getValidator(concreteSchema(descriptor.outputSchema));
  return defineTool({
    name: binding.name,
    description: binding.description,
    kind: "data",
    parallelSafe: !binding.draft,
    input,
    output: binding.output,
    ...(binding.remote === "search_research_history" ? { render: renderHistorySearch } : {}),
    ...(binding.remote === "read_research_history" ? { render: renderHistoryRead } : {}),
    async run(args, { signal }) {
      signal.throwIfAborted();
      const checked = validateInput(args);
      if (!checked.valid) throw new Error(`MCP 工具 ${binding.remote} 输入与目录声明不符。`);
      const result = await client.callTool({ name: descriptor.name, arguments: checked.data }, undefined, {
        signal,
        timeout: 8000,
      });
      if (result.isError) throw new Error(`MCP 工具 ${binding.remote} 未能完成调用。`);
      if (!validateOutput(result.structuredContent).valid)
        throw new Error(`MCP 工具 ${binding.remote} 输出与目录声明不符。`);
      const payload = binding.output.parse(result.structuredContent);
      if (binding.remote === "read_research_history") {
        const page = historyTools.read_research_history.output.parse(payload);
        return {
          payload: page,
          provenance: { source: binding.source, subject: `${page.symbol} · ${page.runId}`, as_of: page.date },
        };
      }
      if (binding.remote === "query_position_disclosures" || binding.remote === "query_position_announcements") {
        const page = z.object({ symbol: z.string(), strategy: z.string(), asOf: z.string() }).parse(payload);
        return { payload, provenance:{source:binding.source,subject:`${page.symbol} · ${page.strategy}`,as_of:page.asOf} };
      }
      return { payload, provenance: { source: binding.source, subject: binding.description } };
    },
  });
}

async function discover(client: Client, signal: AbortSignal) {
  const available = new Map<string, McpTool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    // listTools() replaces the SDK validator cache per page. Bind each approved tool's own validators instead.
    const page = await client.request(
      { method: "tools/list", params: cursor ? { cursor } : {} },
      ListToolsResultSchema,
      { signal },
    );
    for (const tool of page.tools) {
      if (available.has(tool.name)) throw new Error("MCP 目录含有重名工具。");
      available.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error("MCP 工具目录分页游标重复。");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return available;
}

/** Each research task owns its transport. An individual call can be cancelled without ending sibling calls. */
async function connectBoundMcp(
  transport: Transport,
  bindings: readonly SessionBinding[],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const client = new Client({ name: "ashare-research", version: "1.0.0" });
  const deadline = AbortSignal.timeout(8000);
  const startup = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let closing: Promise<void> | undefined;
  const onAbort = () => {
    void close().catch(() => {});
  };
  const close = () => {
    signal?.removeEventListener("abort", onAbort);
    closing ??= client.close();
    return closing;
  };
  try {
    await client.connect(transport, { signal: startup });
    const available = await discover(client, startup);
    const tools = bindings.map((binding) => {
      const descriptor = available.get(binding.remote);
      if (!descriptor) throw new Error(`MCP 缺少工作流所需的工具 ${binding.remote}。`);
      return adapt(client, descriptor, binding);
    });
    startup.throwIfAborted();
    signal?.addEventListener("abort", onAbort, { once: true });
    return { tools, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function connectReadOnlyMcp(
  transport: Transport,
  bindings: readonly ReadOnlyMcpBinding[],
  signal?: AbortSignal,
) {
  return connectBoundMcp(
    transport,
    bindings.map(({ remote, name, description, source, output }) => ({
      remote,
      name,
      description,
      source,
      output,
    })),
    signal,
  );
}

export function openResearchMcp(signal?: AbortSignal) {
  const extension = extname(fileURLToPath(import.meta.url));
  const file = fileURLToPath(new URL(`./mcp-method-server${extension}`, import.meta.url));
  const args = process.versions.bun ? ["--no-env-file", file] : [file];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    stderr: "ignore",
    maxBufferSize: 256 * 1024,
  });
  return connectReadOnlyMcp(
    transport,
    [
      {
        remote: "price_method",
        name: "mcp_price_method",
        source: "MCP:price-method",
        description: "读取行情证据复核方法、版本、计算口径与核对项目。",
        output: priceMethodSchema,
      },
    ],
    signal,
  );
}

/** Only a worker with an externally assigned Run can attach the archive to a research model. */
export function openSessionMcp(
  researchDate: string,
  signal?: AbortSignal,
  selection?: HistoryScope & { historyOnly?: boolean },
) {
  if (!process.env.RESEARCH_RUN_ID) return undefined;
  const history =
    selection &&
    /^(?:\d{6}\.(?:SH|SZ|BJ)|T\d{6}\.SH)$/.test(selection.symbol) &&
    Boolean(process.env.RESEARCH_PROPOSAL_LEASE);
  if (selection?.historyOnly && !history) return undefined;
  const scope = archiveScope(process.env);
  if (scope.asOf !== researchDate) throw new Error("归档授权日期与当前研究截止日不符。");
  const extension = extname(fileURLToPath(import.meta.url));
  const file = fileURLToPath(new URL(`./mcp-session-server${extension}`, import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: process.versions.bun ? ["--no-env-file", file] : [file],
    env: {
      RESEARCH_SESSION_ID: scope.sessionId,
      RESEARCH_RUN_ID: scope.anchor,
      RESEARCH_AS_OF: scope.asOf,
      RESEARCH_CONSOLE_URL: process.env.RESEARCH_CONSOLE_URL ?? "http://127.0.0.1:8000",
      ...(history
        ? {
            RESEARCH_HISTORY_SYMBOL: selection.symbol,
            RESEARCH_HISTORY_MODE: selection.mode,
            RESEARCH_HISTORY_ONLY: selection.historyOnly ? "1" : "0",
          }
        : {}),
      ...(process.env.RESEARCH_PROPOSAL_LEASE
        ? { RESEARCH_PROPOSAL_LEASE: process.env.RESEARCH_PROPOSAL_LEASE }
        : {}),
    },
    stderr: "ignore",
    maxBufferSize: 512 * 1024,
  });
  const available = { ...(selection?.historyOnly ? {} : archiveTools), ...(history ? historyTools : {}) };
  const bindings: SessionBinding[] = Object.entries(available).map(([name, spec]) => ({
    remote: name,
    name,
    ...spec,
    source: "MCP:research-session-archive",
  }));
  if (process.env.RESEARCH_PROPOSAL_LEASE && !selection?.historyOnly) {
    const stock = !selection || history;
    if (stock) for (const [name, reader] of Object.entries(distributionReaders))
      bindings.push({name,remote:name,...reader,source:"MCP:portfolio-distributions"});
    if (stock) bindings.push({name:"query_position_risk", remote:"query_position_risk", ...riskReader,
      source:"MCP:position-risk-archive"});
    if (stock) for (const [name, reader] of Object.entries(dynamicExitTools))
      bindings.push({name,remote:name,...reader,source:"MCP:position-exit-archive"});
    if (stock) bindings.push({name:"query_position_disclosures",remote:"query_position_disclosures",
      ...disclosureReader,source:"MCP:position-disclosures-archive"});
    if (stock) bindings.push({name:"query_position_announcements",remote:"query_position_announcements",
      ...announcementReader,source:"MCP:position-announcements-archive"});
    bindings.push({name:"update_skill_text", remote:"update_skill_text", description:editMaterialDescription,
      source:"MCP:material-edit-proposal", output:editMaterialReceipt, draft:true});
    for (const [name, description] of Object.entries(proposalTools)) {
      const risk = name === "set_stop_loss" || name === "set_take_profit" || name === "set_dynamic_exit";
      if ((risk || name === "correct_trade" || name === "record_distribution") && !stock) continue;
      bindings.push({
        name,
        remote: name,
        description,
        source: risk ? "MCP:position-risk-proposal"
          : ["record_trade", "correct_trade", "record_cash_flow", "record_distribution"].includes(name) ? "MCP:ledger-proposal" : "MCP:cycle-proposal",
        output: proposalReceipt,
        draft: true,
      });
    }
  }
  return connectBoundMcp(transport, bindings, signal);
}

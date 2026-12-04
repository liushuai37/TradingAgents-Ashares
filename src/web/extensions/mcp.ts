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

function adapt(client: Client, descriptor: McpTool, binding: ReadOnlyMcpBinding): Tool {
  if (descriptor.annotations?.readOnlyHint !== true || !descriptor.outputSchema)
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
    parallelSafe: true,
    input,
    output: binding.output,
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
export async function connectReadOnlyMcp(
  transport: Transport,
  bindings: readonly ReadOnlyMcpBinding[],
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

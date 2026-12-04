import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { connectReadOnlyMcp } from "../src/web/extensions/mcp.js";
import { priceMethodSchema } from "../src/web/extensions/mcp-method.js";

const binding = {
  remote: "read",
  name: "mcp_read",
  source: "MCP:test",
  description: "Read one fixture.",
  output: z.strictObject({ score: z.number().min(0) }),
};
const tool = {
  name: "read",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object" as const,
    properties: { key: { type: "string" } },
    required: ["key"],
    additionalProperties: false,
  },
  outputSchema: { type: "object" as const, properties: { score: { type: "number" } }, required: ["score"] },
};
const ctx = { signal: new AbortController().signal };
const pair = () => InMemoryTransport.createLinkedPair();
function server() {
  return new Server({ name: "test", version: "1" }, { capabilities: { tools: {} } });
}

test("discovery is paged and allowlisted; cancellation reaches the handler while a sibling call succeeds", async () => {
  const [clientSide, serverSide] = pair(),
    endpoint = server();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let wake!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    wake = resolve;
  });
  endpoint.setRequestHandler(ListToolsRequestSchema, (request) =>
    request.params?.cursor
      ? { tools: [tool] }
      : { tools: [{ ...tool, name: "unlisted" }], nextCursor: "page-2" },
  );
  endpoint.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    if (params.arguments?.key === "slow") {
      entered();
      await new Promise<void>((resolve) =>
        extra.signal.addEventListener(
          "abort",
          () => {
            wake();
            resolve();
          },
          { once: true },
        ),
      );
    }
    return { content: [], structuredContent: { score: 42 } };
  });
  await endpoint.connect(serverSide);
  const session = await connectReadOnlyMcp(clientSide, [binding]);
  try {
    assert.deepEqual(
      session.tools.map((t) => t.name),
      ["mcp_read"],
    );
    const [read] = session.tools;
    assert.ok(read?.kind === "data");
    assert.equal(read.parallelSafe, true);
    assert.equal(read.input.safeParse({ key: 12 }).success, false);
    await assert.rejects(() => read.run({ key: 12 }, ctx), /输入与目录声明不符/);
    const controller = new AbortController();
    const slow = read.run({ key: "slow" }, { signal: controller.signal });
    await started;
    const fast = read.run({ key: "fast" }, ctx);
    controller.abort();
    await assert.rejects(slow);
    await cancelled;
    assert.deepEqual((await fast).payload, { score: 42 });
    assert.deepEqual((await read.run({ key: "more" }, ctx)).payload, { score: 42 });
  } finally {
    await session.close();
    await endpoint.close();
  }
});

test("missing or mutable MCP tools and cyclic discovery close the connection on startup failure", async () => {
  for (const kind of ["missing", "mutable", "cycle", "duplicate", "taskOnly"]) {
    const [clientSide, serverSide] = pair(),
      endpoint = server();
    let closed = false;
    endpoint.onclose = () => {
      closed = true;
    };
    endpoint.setRequestHandler(ListToolsRequestSchema, () => {
      if (kind === "cycle") return { tools: [], nextCursor: "repeat" };
      if (kind === "duplicate") return { tools: [tool, tool] };
      if (kind === "taskOnly")
        return { tools: [{ ...tool, execution: { taskSupport: "required" as const } }] };
      return { tools: kind === "missing" ? [] : [{ ...tool, annotations: { readOnlyHint: false } }] };
    });
    await endpoint.connect(serverSide);
    await assert.rejects(connectReadOnlyMcp(clientSide, [binding]), /工作流所需|只读|游标|重名|直接返回/);
    assert.equal(closed, true);
  }
});

test("a descriptor without annotations reports the missing read-only contract", async () => {
  const [clientSide, serverSide] = pair();
  const endpoint = server();
  const { annotations: _annotations, ...unannotated } = tool;
  endpoint.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [unannotated] }));
  await endpoint.connect(serverSide);
  try {
    await assert.rejects(connectReadOnlyMcp(clientSide, [binding]), /需要声明只读/);
  } finally {
    await endpoint.close();
  }
});

test("protocol errors, isError responses, and invalid output never become research evidence", async () => {
  const [clientSide, serverSide] = pair(),
    endpoint = server();
  endpoint.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [tool] }));
  endpoint.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    const key = params.arguments?.key;
    if (key === "rpc") throw new Error("remote failure");
    if (key === "error") return { content: [{ type: "text", text: "internal error detail" }], isError: true };
    return { content: [], structuredContent: { score: key === "schema" ? "bad" : -3 } };
  });
  await endpoint.connect(serverSide);
  const session = await connectReadOnlyMcp(clientSide, [binding]);
  try {
    const [read] = session.tools;
    assert.ok(read);
    for (const key of ["rpc", "error", "schema", "contract"])
      await assert.rejects(() => read.run({ key }, ctx));
  } finally {
    await session.close();
    await endpoint.close();
  }
});

test("tools from an earlier discovery page retain their advertised output constraints", async () => {
  const [clientSide, serverSide] = pair(),
    endpoint = server();
  endpoint.setRequestHandler(ListToolsRequestSchema, ({ params }) =>
    params?.cursor
      ? { tools: [] }
      : {
          tools: [
            {
              ...tool,
              outputSchema: { ...tool.outputSchema, properties: { score: { type: "integer", maximum: 3 } } },
            },
          ],
          nextCursor: "final",
        },
  );
  endpoint.setRequestHandler(CallToolRequestSchema, () => ({
    content: [],
    structuredContent: { score: 100 },
  }));
  await endpoint.connect(serverSide);
  const session = await connectReadOnlyMcp(clientSide, [binding]);
  try {
    const [read] = session.tools;
    assert.ok(read);
    await assert.rejects(() => read.run({ key: "too high" }, ctx));
  } finally {
    await session.close();
    await endpoint.close();
  }
});

test("ending a task shuts down its real stdio child; a pre-cancelled session does not spawn", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--no-env-file",
      fileURLToPath(new URL("../src/web/extensions/mcp-method-server.ts", import.meta.url)),
    ],
    stderr: "ignore",
  });
  const controller = new AbortController();
  const bindings = [{ ...binding, remote: "price_method", output: priceMethodSchema }];
  const session = await connectReadOnlyMcp(transport, bindings, controller.signal);
  const pid = transport.pid;
  assert.ok(pid);
  controller.abort();
  await session.close();
  assert.equal(transport.pid, null);
  assert.throws(
    () => process.kill(pid, 0),
    (err: NodeJS.ErrnoException) => err.code === "ESRCH",
  );
  await assert.rejects(connectReadOnlyMcp(transport, bindings, controller.signal));
  assert.equal(transport.pid, null);
});

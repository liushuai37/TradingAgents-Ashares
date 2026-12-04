import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { priceMethod, priceMethodSchema } from "./mcp-method.js";

// This subprocess only serves a versioned static method over stdio. No network or data credentials.
const server = new McpServer({ name: "price-method", version: priceMethod.version });
server.registerTool(
  "price_method",
  {
    description: "读取已版本化的行情证据复核口径和检查项。",
    inputSchema: z.strictObject({}),
    outputSchema: priceMethodSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => ({
    structuredContent: priceMethod,
    content: [{ type: "text", text: JSON.stringify(priceMethod) }],
  }),
);
await server.connect(new StdioServerTransport());

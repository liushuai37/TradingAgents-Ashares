import {
  type ModelChunk,
  type ModelClient,
  type ModelRequest,
  type ToolCall,
  type ToolOutcome,
  VERSION,
} from "../contracts/index.js";
import { DEFAULT_LIMITS, type Limits } from "../contracts/limits.js";
import { route } from "../data/router.js";
import { Engine } from "../engine/engine.js";
import { priceHistoryTool } from "../tools/price-history.js";
import { ToolRegistry } from "../tools/registry.js";
import { openResearchMcp } from "../web/extensions/mcp.js";
import { auditPriceSeries, describeAudit, PRICE_AUDIT } from "./audit-price-series.js";
import type { Workflow, WorkflowContext, WorkflowExecution } from "./registry.js";
import { workflowRole } from "./review-role.js";

type RemoteReview = { client: ModelClient; limits: Limits; contextWindow: number; maxOutputTokens?: number };
const usage = { inputTokens: 0, outputTokens: 0 };
function gather(ctx: WorkflowContext, nodes: string[], results: ToolOutcome[]): ToolCall | undefined {
  const name = nodes[results.length];
  if (!name) return undefined;
  const callId = `review-${results.length + 1}`;
  if (name === "mcp_price_method") return { name, callId, args: {} };
  if (name === "price_history")
    return { name, callId, args: { symbol: ctx.input.symbol, period: "5d", end: ctx.input.date } };
  if (name === "audit_price_series")
    return {
      name,
      callId,
      args: { methodEvidenceId: results[0]?.evidence ?? "", evidenceId: results[1]?.evidence ?? "" },
    };
  throw new Error("未注册的行情复核节点。");
}

/** Generate the mandatory research steps locally through the ordinary tool loop. Only interpretation uses the remote model. */
function reviewClient(ctx: WorkflowContext, workflow: Workflow, remote?: ModelClient): ModelClient {
  const nodes = workflow.nodes.flatMap((n) => (n.tool ? [n.tool] : []));
  return {
    model: remote?.model ?? "offline-fixture",
    async *stream(request: ModelRequest, signal): AsyncGenerator<ModelChunk> {
      signal?.throwIfAborted();
      const results = request.messages.flatMap((m) => (m.role === "tool" ? m.results : []));
      const bad = results.find((r) => r.isError || !r.evidence);
      if (bad) {
        yield {
          type: "error",
          error: { kind: "provider", message: `复核节点 ${bad.name} 失败：${bad.output}`, retryable: false },
        };
        return;
      }
      const call = gather(ctx, nodes, results);
      if (call) {
        if (request.toolChoice === "none") {
          yield {
            type: "error",
            error: {
              kind: "provider",
              message: "工作流预算不足，无法完成全部证据复核节点。",
              retryable: false,
            },
          };
          return;
        }
        yield { type: "tool-call", ...call };
        yield { type: "finish", reason: "tool-calls", usage };
        return;
      }
      if (remote) {
        for await (const chunk of remote.stream({ ...request, toolChoice: "none" }, signal)) {
          if (chunk.type === "tool-call") {
            yield {
              type: "error",
              error: { kind: "provider", message: "复核报告步骤不能再次调用工具。", retryable: false },
            };
            return;
          }
          yield chunk;
        }
        return;
      }
      const id = results.at(-1)?.evidence;
      const audit = PRICE_AUDIT.parse(id && ctx.evidence.get(id)?.payload);
      yield {
        type: "text",
        text: `# 行情证据复核\n\n按方法清单 [${audit.methodEvidenceId}] 核验原始行情 [${audit.evidenceId}]。\n\n${describeAudit(audit)} [${id}]\n\n以上仅反映样本区间的已知行情。`,
      };
      yield { type: "finish", reason: "stop", usage };
    },
  };
}

export async function priceReview(
  ctx: WorkflowContext,
  workflow: Workflow,
  remote?: RemoteReview,
): Promise<WorkflowExecution> {
  const { input, evidence } = ctx;
  const { role, system } = workflowRole(workflow, ctx.roles.resolve(workflow.roles[0] ?? "")());
  const mcp = await openResearchMcp(ctx.signal);
  try {
    const history = priceHistoryTool(
      route(ctx.providers).capabilities.priceHistory,
      () => new Date(`${input.date}T12:00:00Z`),
    );
    const audit = auditPriceSeries(input.symbol, input.date);
    const registry = new ToolRegistry([history, audit, ...mcp.tools]);
    registry.specs(role.tools);
    const limits = remote?.limits ?? { ...DEFAULT_LIMITS, question: { steps: role.steps } };
    const client = reviewClient(ctx, workflow, remote?.client);
    const engine = new Engine({
      client,
      registry,
      evidence,
      version: VERSION,
      signUpNudge: false,
      limits,
      main: {
        name: role.name,
        system,
        tools: role.tools,
        caps: { steps: role.steps },
        ...(remote ? { contextWindow: remote.contextWindow } : {}),
        ...(remote?.maxOutputTokens ? { maxOutputTokens: remote.maxOutputTokens } : {}),
      },
    });
    return { engine, retainedTools: [audit.name, ...mcp.tools.map((t) => t.name)], close: () => mcp.close() };
  } catch (error) {
    await mcp.close();
    throw error;
  }
}

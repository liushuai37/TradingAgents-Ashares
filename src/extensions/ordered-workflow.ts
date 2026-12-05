import {
  type JsonValue,
  type ModelChunk,
  type ModelClient,
  type ModelRequest,
  type ToolOutcome,
  VERSION,
} from "../contracts/index.js";
import { DEFAULT_LIMITS, type Limits } from "../contracts/limits.js";
import { Engine } from "../engine/engine.js";
import { ToolRegistry } from "../tools/registry.js";
import type { Tool } from "../tools/tool.js";
import type { Workflow, WorkflowContext, WorkflowExecution } from "./registry.js";
import { workflowRole } from "./review-role.js";

export type RemoteReview = {
  client: ModelClient;
  limits: Limits;
  contextWindow: number;
  maxOutputTokens?: number;
};
export type WorkflowStep = {
  tool: Tool;
  args: (results: ToolOutcome[]) => Record<string, JsonValue>;
  retain?: boolean;
};
type OfflineReport = (results: ToolOutcome[]) => string;
const usage = { inputTokens: 0, outputTokens: 0 };
function orderedClient(
  steps: readonly WorkflowStep[],
  offlineReport: OfflineReport,
  remote?: ModelClient,
): ModelClient {
  return {
    model: remote?.model ?? "offline-fixture",
    async *stream(request: ModelRequest, signal): AsyncGenerator<ModelChunk> {
      signal?.throwIfAborted();
      const results = request.messages.flatMap((m) => (m.role === "tool" ? m.results : []));
      const bad = results.find((r) => r.isError || !r.evidence);
      if (bad) {
        yield {
          type: "error",
          error: { kind: "provider", message: `研究节点 ${bad.name} 失败：${bad.output}`, retryable: false },
        };
        return;
      }
      const step = steps[results.length];
      if (step) {
        yield* nextTool(step, results, request.toolChoice !== "none");
        return;
      }
      if (remote) {
        yield* reportStream(remote, request, signal);
        return;
      }
      yield { type: "text", text: offlineReport(results) };
      yield { type: "finish", reason: "stop", usage };
    },
  };
}

function* nextTool(step: WorkflowStep, results: ToolOutcome[], permitted: boolean): Generator<ModelChunk> {
  if (!permitted) {
    yield {
      type: "error",
      error: {
        kind: "provider",
        message: "工作流预算不足，无法完成全部证据研究节点。",
        retryable: false,
      },
    };
    return;
  }
  yield {
    type: "tool-call",
    callId: `workflow-${results.length + 1}`,
    name: step.tool.name,
    args: step.args(results),
  };
  yield { type: "finish", reason: "tool-calls", usage };
}

export async function* reportStream(
  remote: ModelClient,
  request: ModelRequest,
  signal?: AbortSignal,
): AsyncGenerator<ModelChunk> {
  for await (const chunk of remote.stream({ ...request, toolChoice: "none" }, signal)) {
    if (chunk.type === "tool-call") {
      yield {
        type: "error",
        error: { kind: "provider", message: "报告步骤不能再次调用工具。", retryable: false },
      };
      return;
    }
    yield chunk;
  }
}

function verifySteps(workflow: Workflow, steps: WorkflowStep[]) {
  const names = workflow.nodes.flatMap((n) => (n.tool ? [n.tool] : []));
  if (names.length !== steps.length || steps.some((s, i) => s.tool.name !== names[i]))
    throw new Error("工作流执行工具与节点声明不一致。");
}

export function orderedWorkflow(
  ctx: WorkflowContext,
  workflow: Workflow,
  steps: WorkflowStep[],
  offlineReport: OfflineReport,
  remote?: RemoteReview,
): WorkflowExecution {
  const { role, system } = workflowRole(workflow, ctx.roles.resolve(workflow.roles[0] ?? "")(), ctx.materials);
  verifySteps(workflow, steps);
  const registry = new ToolRegistry(steps.map((step) => step.tool), ctx.materials?.toolNotes);
  registry.specs(role.tools);
  const engine = new Engine({
    client: orderedClient(steps, offlineReport, remote?.client),
    registry,
    evidence: ctx.evidence,
    ...(ctx.initialHistory ? { initialHistory: ctx.initialHistory } : {}),
    version: VERSION,
    signUpNudge: false,
    limits: remote?.limits ?? { ...DEFAULT_LIMITS, question: { steps: role.steps } },
    main: {
      name: role.name,
      system,
      tools: role.tools,
      caps: { steps: role.steps },
      ...(remote ? { contextWindow: remote.contextWindow } : {}),
      ...(remote?.maxOutputTokens ? { maxOutputTokens: remote.maxOutputTokens } : {}),
    },
  });
  return { engine, retainedTools: steps.filter((s) => s.retain).map((s) => s.tool.name) };
}

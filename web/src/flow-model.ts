import type { Event, EventEnvelope } from "../../src/contracts/events";
import { progressRow } from "./progress";

export type { TaskStatus } from "./task-data";
export type NodeStatus = "running" | "completed" | "failed" | "capped";
type ToolResult = Extract<Event, { type: "tool.completed" }>;
type TurnResult = Extract<Event, { type: "turn.completed" }>;

type BaseNode = {
  seq: number;
  started: string;
  ended?: string;
  status: NodeStatus;
  detail?: string;
  children: FlowNode[];
};
export type AgentNode = BaseNode & {
  kind: "agent";
  run: string;
  parent?: string;
  title: string;
  model: string;
  steps: number;
};
export type ToolNode = BaseNode & {
  kind: "tool";
  name: string;
  label: string;
  result?: ToolResult;
};
export type FlowNode = AgentNode | ToolNode;

/** Join events in execution order. Model call IDs are local to a run, including delegated runs. */
export function researchFlow(events: readonly EventEnvelope[]) {
  const ordered = [...new Map(events.map((item) => [item.seq, item])).values()].sort((a, b) => a.seq - b.seq);
  const milestones = ordered.flatMap((item) => progressRow(item) ?? []);
  const roots: FlowNode[] = [];
  const nodes: FlowNode[] = [];
  const runs = new Map<string, AgentNode>();
  const calls = new Map<string | undefined, Map<string, ToolNode>>();
  let callCount = 0;
  let answer: TurnResult | undefined;
  let stopReason = "";
  for (const { event, seq, ts, run, parent } of ordered) {
    const actor = run ? runs.get(run) : undefined;
    switch (event.type) {
      case "agent.started": {
        if (!run) break;
        const node: AgentNode = {
          seq,
          started: ts,
          status: "running",
          kind: "agent",
          run,
          parent,
          children: [],
          title: event.label ?? (event.agent === "main" ? "主研究 Agent" : event.agent),
          model: event.model,
          steps: 0,
        };
        // Link a delegated run to its initiating tool, or directly to its parent when a call ID is absent.
        const launcher = event.call && parent ? calls.get(parent)?.get(event.call) : undefined;
        const owner = launcher ?? (parent ? runs.get(parent) : undefined);
        (owner?.children ?? roots).push(node);
        nodes.push(node);
        runs.set(run, node);
        break;
      }
      case "model.step.completed":
        if (actor) actor.steps++;
        break;
      case "agent.completed":
      case "agent.capped":
      case "agent.failed":
        if (actor) {
          actor.status =
            event.type === "agent.failed" ? "failed" : event.type === "agent.capped" ? "capped" : "completed";
          actor.ended = ts;
          if (event.type === "agent.failed") actor.detail = event.error.message;
          if (event.type === "agent.capped") actor.detail = `触及运行限制 · ${event.cap}`;
        }
        break;
      case "tool.called": {
        const node: ToolNode = {
          seq,
          started: ts,
          status: "running",
          kind: "tool",
          children: [],
          name: event.name,
          label: event.label,
        };
        (actor?.children ?? roots).push(node);
        nodes.push(node);
        const runCalls = calls.get(run) ?? new Map<string, ToolNode>();
        runCalls.set(event.call, node);
        calls.set(run, runCalls);
        callCount++;
        break;
      }
      case "tool.completed":
      case "tool.failed": {
        const tool = calls.get(run)?.get(event.call);
        if (!tool) break;
        tool.ended = ts;
        if (event.type === "tool.completed") {
          tool.status = "completed";
          tool.result = event;
        } else {
          tool.status = "failed";
          tool.detail = event.error.message;
        }
        break;
      }
      case "turn.completed":
        answer = event;
        break;
      case "turn.failed":
        stopReason = event.error.message;
        break;
      case "turn.cancelled":
        stopReason = "研究已取消";
        break;
    }
  }
  const citations = new Map(answer?.sources?.map((source) => [source.id, source.n]));
  const intervals = nodes.flatMap((node) => {
    if (!node.ended) return [];
    const start = Date.parse(node.started);
    const end = Date.parse(node.ended);
    return end >= start ? [{ node, start, end }] : [];
  });
  return {
    ordered,
    agents: [...runs.values()],
    roots,
    tools: nodes.filter((node): node is ToolNode => node.kind === "tool"),
    agentCount: runs.size,
    callCount,
    answer,
    stopReason,
    citations,
    milestones,
    intervals,
  };
}

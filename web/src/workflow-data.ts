import type manifest from "../../src/extensions/catalog.json";
import type { ResearchInput } from "./task-data";

export type WorkflowCatalog = typeof manifest;
export type Workflow = WorkflowCatalog["workflows"][number];

export function scopeLabel(scope: string) {
  return scope === "stock" ? "个股" : scope === "market" ? "A 股市场" : "个股与市场";
}

export function selectWorkflow(input: ResearchInput, flow: Workflow) {
  const next = { ...input, workflowId: flow.id };
  if (!input.comparisonId && !input.marketId && flow.scope === "market") {
    next.symbol = "A股市场";
  }
  return next;
}

export function workflowRestriction(flow: Workflow, input: ResearchInput, steps?: number) {
  if (flow.scope === "stock" && input.symbol === "A股市场") return "此工作流仅适用于个股。";
  if (flow.scope === "market" && input.symbol !== "A股市场") return "此工作流需要 A 股市场范围。";
  if (!flow.supportsAttachments && (input.marketId || input.comparisonId || input.cockpitSnapshotId))
    return "此工作流需要独立取数，请先解除快照绑定。";
  if (steps !== undefined && steps < flow.minSteps)
    return `工作流至少需要 ${flow.minSteps} 步，请调整研究深度或设置中的步数。`;
  return "";
}

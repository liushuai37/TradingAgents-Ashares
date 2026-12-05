import type { AgentFile } from "../agents/agent-file.js";
import type { EventEnvelope, Message, Source } from "../contracts/index.js";
import { aShareProviders } from "../data/ashares/provider.js";
import { instrumentCodes } from "../data/ashares/symbols.js";
import type { Providers } from "../data/router.js";
import type { Engine } from "../engine/engine.js";
import type { EvidenceStore } from "../tools/evidence-store.js";
import type { ResearchInput } from "../web/research.js";
import catalog from "./catalog.json" with { type: "json" };
import { loadRole } from "./review-role.js";
import { methodSampleBars } from "./special-sample.js";
import type { RunMaterials } from "./research-materials.js";

export type Workflow = (typeof catalog.workflows)[number];
export const workflowCatalog = catalog;

/** Populated by trusted application code at startup; the task supplies only an identifier. */
export class Registry<T> {
  private readonly entries = new Map<string, T>();
  register(id: string, item: T) {
    if (this.entries.has(id)) throw new Error(`扩展 ${id} 已注册。`);
    this.entries.set(id, item);
  }
  resolve(id: string): T {
    if (!this.entries.has(id)) throw new Error(`未注册的扩展：${id}。`);
    return this.entries.get(id) as T;
  }
}

export type WorkflowExecution = {
  engine: Engine;
  retainedTools?: readonly string[];
  close?: () => Promise<void>;
};
export type WorkflowContext = {
  input: ResearchInput;
  materials?: RunMaterials;
  providers: Providers;
  evidence: EvidenceStore;
  initialHistory?: Message[];
  roles: Registry<() => AgentFile>;
  signal?: AbortSignal;
};
export type WorkflowHook = {
  before?(input: ResearchInput, workflow: Workflow): void;
  observe?(event: EventEnvelope): void;
  accept?(sources: readonly Source[]): void;
  failed?(cause: unknown): void;
};
export type WorkflowFactory = (ctx: WorkflowContext, workflow: Workflow) => Promise<WorkflowExecution>;
export type RegisteredWorkflow = {
  descriptor: Workflow;
  prepare: WorkflowFactory;
  hooks?: (input: ResearchInput) => WorkflowHook[];
};
export class ResearchExtensions {
  readonly vendors = new Registry<(asOf: string, workflowId?: string) => Providers>();
  private readonly vendorIds = { offline: "offline", tushare: "tushare" };
  readonly roles = new Registry<() => AgentFile>();
  readonly workflows = new Registry<RegisteredWorkflow>();
  constructor() {
    for (const { id } of workflowCatalog.roles) this.roles.register(id, () => loadRole(id));
    this.vendors.register("offline", (asOf, id) =>
      aShareProviders(
        "offline",
        asOf,
        id === "chan-theory" || id === "dragon-tiger" ? { offlineBars: methodSampleBars } : {},
      ),
    );
    this.vendors.register("tushare", (asOf) => aShareProviders("tushare", asOf));
  }
  register(workflow: RegisteredWorkflow) {
    this.workflows.register(workflow.descriptor.id, workflow);
  }
  bindVendor(mode: ResearchInput["mode"], id: string) {
    this.vendors.resolve(id);
    this.vendorIds[mode] = id;
  }
  providersFor(mode: ResearchInput["mode"], asOf: string, workflowId?: string) {
    return this.vendors.resolve(this.vendorIds[mode])(asOf, workflowId);
  }
}

export function checkWorkflow(input: ResearchInput, workflow: Workflow) {
  const saved = input.config?.workflow;
  if (saved && (saved.id !== workflow.id || saved.version !== workflow.version))
    throw new Error("任务保存的工作流版本不可用。");
  if (workflow.scope === "stock" && !instrumentCodes.stock.test(input.symbol))
    throw new Error("该工作流需要选择一只 A 股股票。");
  if (workflow.scope === "market" && input.symbol !== "A股市场")
    throw new Error("该工作流需要使用 A 股市场范围。");
  if (
    !workflow.supportsAttachments &&
    (input.marketId || input.comparisonId || input.market || input.comparison ||
      input.frameworkInstanceIds?.length || input.frameworkSnapshots?.length || input.cockpitSnapshotId || input.cockpitSnapshot ||
      input.automaticEventId || input.automaticTrigger)
  )
    throw new Error("该工作流独立采集行情，请先解除已选快照绑定。");
  if (input.config && input.config.limits.question.steps < workflow.minSteps)
    throw new Error(`工作流至少需要 ${workflow.minSteps} 步。`);
}

export function reviewHook(workflow: Workflow): WorkflowHook {
  const names = workflow.nodes.flatMap((node) => (node.tool ? [node.tool] : []));
  const collected: string[] = [];
  return {
    observe({ event }) {
      if (event.type === "turn.completed" && event.missingCitations?.length)
        throw new Error(`${workflow.label}报告引用了未生成的证据。`);
      if (event.type === "tool.called" && event.name !== names[collected.length])
        throw new Error(`${workflow.label}节点顺序与已保存的工作流不一致。`);
      if (event.type === "tool.completed" && event.evidence) collected.push(event.evidence);
    },
    accept(sources) {
      const cited = new Set(sources.map((s) => s.id));
      if (collected.length !== names.length || collected.some((id) => !cited.has(id)))
        throw new Error(`${workflow.label}报告必须引用每一步生成的证据。`);
    },
  };
}

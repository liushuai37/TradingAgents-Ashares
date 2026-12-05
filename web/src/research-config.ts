import type { Depth } from "../../src/web/config-contract";
import type { ResearchInput } from "./task-data";

export type { Depth, ResearchConfigSnapshot } from "../../src/web/config-contract";

export type Preferences = {
  defaultMode: "offline" | "tushare";
  defaultDepth: Depth;
  defaultModel: string | null;
  maxSteps: number | null;
};
export type ConsoleSettings = {
  defaults: Preferences;
  profiles: string[];
  serverModel: string | null;
  serverMaxSteps: number;
  depthCaps: Record<Depth, number | null>;
  tushareConfigured: boolean;
  engineVersion: string;
};
export const depthNames = { quick: "快速", standard: "标准", deep: "深入" } as const;
export function depthSteps(settings: ConsoleSettings, depth: Depth, maximum = settings.defaults.maxSteps) {
  const caps = [settings.serverMaxSteps, maximum, settings.depthCaps[depth]];
  return Math.min(...caps.filter((limit) => limit !== null));
}

export function submissionIntent(input: ResearchInput, previous?: { body: string; key: string }) {
  const { symbol, date, question, mode, modelProfile, depth, comparisonId, marketId, workflowId } = input;
  const body = JSON.stringify({
    symbol: symbol.trim().toUpperCase(),
    date,
    question: question.trim(),
    mode,
    comparisonId,
    marketId,
    cockpitSnapshotId:input.cockpitSnapshotId,
    workflowId,
    ...(input.frameworkInstanceIds?.length ? { frameworkInstanceIds: input.frameworkInstanceIds } : {}),
    ...(mode === "tushare" ? { modelProfile, depth } : {}),
  });
  return previous?.body === body ? previous : { body, key: crypto.randomUUID() };
}

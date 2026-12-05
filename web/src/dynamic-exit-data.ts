import type { RiskData } from "./risk-data";
export const exitConditions = {
  turtle_exit: "海龟退出（任一已确认退出）",
  channel_exit: "通道退出",
  protective_stop: "保护性止损退出",
} as const;
export type ExitCondition = keyof typeof exitConditions;
export const exitStates = {
  no_position: "该策略无持仓",
  unconfigured: "尚未设置",
  cleared: "已清除",
  waiting_evidence: "等待可核实的框架证据",
  stale_evidence: "框架证据已过期",
  failed: "评估失败",
  no_match: "已核对，条件未命中",
  matched: "已触发研究退出提醒",
  withdrawn: "先前触发已撤回",
} as const;
export type ExitChoice = {
  instanceId: string;
  frameworkId: string;
  variant: string;
  samplingPeriod: string;
  ruleVersion: string;
  stateId: string;
  conditions: ExitCondition[];
};
export type ExitSource = {
  runId: string;
  sessionId: string;
  evidenceId: string;
  instanceId: string;
  observationId: string;
  reportDigest: string;
  reportUrl: string;
  runDate: string;
  reportedAt: string;
  asOf: string;
  dataVersion: string;
  ruleVersion: string;
};
export type ExitRule = {
  id: string;
  revision: string;
  cycleId: string;
  sessionId: string;
  recordedAt: string;
  instanceId: string | null;
  condition: ExitCondition | null;
  frameworkId: string | null;
  variant: string | null;
  ruleVersion: string | null;
  seedStateId: string | null;
  source: ExitSource | null;
  reason: string;
};
export type ExitEvaluation = {
  id: string;
  revision: string;
  cycleId: string;
  sessionId: string;
  state: keyof typeof exitStates;
  reason: string | null;
  checkedAt: string;
  asOf: string | null;
  observation: Record<string, unknown> | null;
  event: Record<string, unknown> | null;
  alertId: string | null;
  relatedAlertId?: string | null;
  activeAlertId?: string | null;
  activeAlertAt?: string | null;
  unverifiedDays?: string[];
};
export type ExitEntry =
  | (ExitRule & { type: "rule" })
  | (ExitEvaluation & { type: "alert" | "evaluation"; recordedAt: string });
export type ExitData = Pick<
  RiskData,
  | "mode"
  | "symbol"
  | "strategy"
  | "asOf"
  | "knownAt"
  | "cycleId"
  | "sessionId"
  | "quantity"
  | "positionVerified"
  | "revision"
> & {
  state: keyof typeof exitStates;
  stateReason: string | null;
  choices: ExitChoice[];
  rule: ExitRule | null;
  lastEvaluation: ExitEvaluation | null;
  history: ExitEntry[];
  nextOffset: number | null;
};
export type ExitDraft = {
  expectedRevision: string;
  cycleId: string;
  instanceId: string;
  condition: ExitCondition | "";
  sourceMode: "manual" | "report";
  runId: string;
  evidenceId: string;
  reason: string;
};
export function choiceLabel(c: ExitChoice) {
  return [
    c.frameworkId === "turtle" ? "海龟交易" : c.frameworkId,
    c.variant,
    c.samplingPeriod === "1d" ? "日线" : c.samplingPeriod,
    c.ruleVersion,
    c.instanceId.slice(0, 12),
  ]
    .filter(Boolean)
    .join(" · ");
}
export function requiresExitReason(d: ExitDraft) {
  return !d.instanceId || d.sourceMode === "manual";
}
export function exitChange(d: ExitDraft, choices: ExitChoice[]) {
  const reason = d.reason.trim();
  if (reason.length > 1000) throw new Error("说明最多可填写 1,000 字。");
  if (!reason && requiresExitReason(d)) throw new Error("请填写人工设置或清除条件的依据。");
  if (!d.instanceId && !d.condition)
    return { instanceId: null, condition: null, reason, expectedRevision: d.expectedRevision };
  const choice = choices.find((c) => c.instanceId === d.instanceId);
  if (!choice || !d.condition || !choice.conditions.includes(d.condition))
    throw new Error("请选择当前可用的框架实例及其退出条件。");
  let sourceRunId: string | undefined, sourceEvidenceId: string | undefined;
  if (d.sourceMode === "report") {
    sourceRunId = d.runId.trim();
    sourceEvidenceId = d.evidenceId.trim() || undefined;
    if (!sourceRunId) throw new Error("请选择一份引用该实例观察的已完成报告，或输入其轮次编号。");
  }
  return {
    instanceId: d.instanceId,
    condition: d.condition,
    expectedRevision: d.expectedRevision,
    reason,
    ...(sourceRunId ? { sourceRunId, ...(sourceEvidenceId ? { sourceEvidenceId } : {}) } : {}),
  };
}

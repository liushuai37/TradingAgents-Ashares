import { sessionHref, sessionsApi } from "../session-data";
import type { TaskStatus } from "../task-data";
import type { CycleDisclosureCoverage, DisclosureRecord } from "../portfolio-disclosure-data";
import type { AnnouncementRecord, CycleAnnouncementCoverage } from "../portfolio-announcement-data";

export const cycleHref = (sid: string) => sessionHref({ session: sid }) + "&panel=cycle";
export const cycleApi = (sid: string) => sessionsApi + "/" + encodeURIComponent(sid) + "/cycle";
export const issues = {
  algorithm: "算法计算",
  rule: "研究规则",
  analysis: "Agent 分析",
  execution: "实际执行",
} as const;
export type Issues = Record<keyof typeof issues, string>;
export type Action = "trade" | "abstain";
export type CycleRun = {
  runId: string;
  number: number;
  date: string;
  status: TaskStatus;
  reportAvailable: boolean;
  materialCoverage?: "captured" | "unrecorded";
};
export type Decision = {
  id: string;
  sessionId: string;
  runId: string | null;
  action: Action;
  reason: string;
  recordedAt: string;
  researchAsOf: string | null;
};
type Amount = number | null;
export type Totals = {
  quantity: Amount;
  pnl: Amount;
  returnPct: Amount;
  realized: Amount;
  fees: Amount;
  holdingDays: Amount;
  marketValue: Amount;
};
export type Metrics = {
  asOf: string;
  status: "no_trades" | "complete" | "incomplete";
  totals: Totals;
  strategies: (Totals & { strategy: string })[];
  period: { start: string | null; end: string | null };
  drawdown: {
    status: string;
    maxPct: Amount;
    peakDate: string | null;
    troughDate: string | null;
    peakBasis: string | null;
  };
  equityPath: {
    date: string;
    quantity: number;
    equity: Amount;
    cash: Amount;
    marketValue: Amount;
    mark: { source?: string; price?: number } | null;
  }[];
  issues: string[];
  methodology: Record<string, string>;
};
export type Evidence = {
  knownAt?: string;
  coverage?: { initialSignal?: string; reports?: string };
  evaluations?: { runId: string; id: string; asOf: string; verificationRunId: string }[];
  runs: CycleRun[];
  signals: {
    id: string;
    runId: string;
    day?: string;
    knownAt?: string;
    ruleId?: string;
    revision?: number;
    strategy?: string;
  }[];
  frameworks: { runId: string; instanceId: string; observationId?: string }[];
  materials: { runId: string; materialId: string; version: string }[];
  observations: {
    runId: string;
    kind: string;
    seq: number;
    evidence?: string;
    asOf?: string;
    source?: string;
    observation?: { date: string; close: string } | null;
  }[];
  trades: {
    id: string;
    date: string;
    time: string;
    strategy?: string;
    side: "buy" | "sell";
    quantity: number;
    price: number;
    fees: number;
  }[];
  cockpits: { snapshotId: string; runId?: string }[];
  disclosureCoverage?: CycleDisclosureCoverage[];
  announcementCoverage?: CycleAnnouncementCoverage[];
  monitorAlerts: {
    kind: string;
    source?: string;
    day: string;
    message: string;
    count?: number;
    strategy?: string;
    firstAt?: string;
    alertId?: string | null;
    relatedAlertId?: string | null;
    riskEvidence?:
      | { rule: Record<string, unknown>; evaluation: Record<string, unknown> }
      | { disclosure: DisclosureRecord }
      | { disclosureCoverage: CycleDisclosureCoverage }
      | { announcement: AnnouncementRecord }
      | { announcementCoverage: CycleAnnouncementCoverage };
  }[];
};
export type Review = {
  id: string;
  sessionId: string;
  decisionId: string;
  asOf: string;
  followupRunId: string | null;
  summary: string;
  issues: Issues;
  suggestions: string[];
  reviewedChange?: { previousReviewId: string; runId: string; reportDigest: string; operatorNote: string };
  recordedAt: string;
  path: "traded" | "abstained";
  metrics: Metrics;
  evidence: Evidence;
};
export type Cycle = {
  sessionId: string;
  state: "open" | "reviewed" | "closed";
  archivedAt: string | null;
  closedAt: string | null;
  closeReason: string | null;
  decisions: Decision[];
  reviews: Review[];
  runs: CycleRun[];
  metrics: Metrics;
  evidence: Evidence;
};
export const actionText = (action: Action) => (action === "trade" ? "交易" : "放弃交易");
export function successfulRuns(runs: CycleRun[]) {
  return runs.filter((r) => r.status === "succeeded" && r.reportAvailable && r.date);
}
export function followups(runs: CycleRun[], decision: Decision, asOf: string) {
  const initial = runs.find((r) => r.runId === decision.runId);
  return successfulRuns(runs).filter(
    (r) =>
      initial &&
      r.number > initial.number &&
      decision.researchAsOf &&
      r.date > decision.researchAsOf &&
      r.date <= asOf,
  );
}
export function recordedDate(value: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "未记录";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

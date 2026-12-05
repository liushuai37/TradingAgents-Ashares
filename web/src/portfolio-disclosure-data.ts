import type { RiskData } from "./risk-data";

export const coverageLabels = {
  offline: "离线账户未采集",
  no_position: "该策略无持仓",
  waiting: "等待首次核验",
  unconfigured: "采集来源未配置",
  unauthorized: "来源未授权",
  unverified: "未留存采集回执",
  failed: "采集失败",
  empty: "已检查，区间内未返回审计记录",
  observed: "已检查，有可核验的审计记录",
  stale: "来源覆盖已过期",
} as const;
type CoverageState = keyof typeof coverageLabels;

export type DisclosureRecord = {
  id: string;
  cycleId: string;
  sessionId: string | null;
  symbol: string;
  strategy: string;
  quantity: number;
  source: string;
  sourceName: string | null;
  requestId?: string | null;
  availableAt?: string | null;
  absent?: boolean;
  rawDataVersion?: string | null;
  rawAvailableAt?: string | null;
  riskSince?: string | null;
  announcementRelation?: "earlier_day" | "same_day" | "later_day";
  dataVersion: string;
  annDate: string;
  annPrecision: "day";
  endDate: string;
  raw: Record<string, unknown>;
  opinion: string;
  classification: "adverse" | "disclaimer" | null;
  status: "baseline" | "alert" | "revised" | "withdrawn" | "missing" | "restored";
  firstSeenAt: string;
  recordedAt: string;
  priorId: string | null;
  alertId: string | null;
  relatedAlertId: string | null;
};

export type DisclosureData = Pick<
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
> & {
  state: CoverageState;
  stateReason: string | null;
  coverage: {
    state: CoverageState;
    lastState?: CoverageState;
    reason: string | null;
    source: string;
    sourceName?: string | null;
    requestId?: string | null;
    availableAt?: string | null;
    from: string | null;
    to: string | null;
    checkedAt: string | null;
    firstSeenAt: string | null;
    dataVersion: string | null;
    count: number | null;
  };
  records: DisclosureRecord[];
  nextOffset: number | null;
};

export type CycleDisclosureCoverage = {
  cycleId: string;
  sessionId: string;
  symbol: string;
  strategy: string;
  openedAt: string;
  closedAt: string | null;
  coverage: DisclosureData["coverage"] & { linkedAt?: string | null };
};

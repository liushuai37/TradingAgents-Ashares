import { isCalendarDate } from "../../../src/contracts/dates";
import { shanghaiToday } from "../dataset-query";
import type { DisclosureRecord } from "../portfolio-disclosure-data";
import type { AnnouncementData, AnnouncementRecord } from "../portfolio-announcement-data";

export type AccountMode = "offline" | "tushare";
type MaybeNumber = number | null;
export type IndexQuote = {
  symbol: string;
  name: string;
  close: MaybeNumber;
  changePct: MaybeNumber;
  asOf: string | null;
  points: { time: string; close: number }[];
  status: string;
  minuteStatus: string;
};
export type Venue = {
  venue: "ALL" | "SH" | "SZ" | "BJ";
  basis?: "daily" | "minute" | "unpublished";
  calendarStatus?: string;
  closeAvailableAt?: string | null;
  closeCoverage?: "complete" | "partial" | "unverified";
  previousComparable?: boolean | null;
  comparisonReason?: string | null;
  listed: MaybeNumber;
  quoted: MaybeNumber;
  suspended: MaybeNumber;
  missing: MaybeNumber;
  up: MaybeNumber;
  down: MaybeNumber;
  flat: MaybeNumber;
  unknownDirection: MaybeNumber;
  upLimit: MaybeNumber;
  downLimit: MaybeNumber;
  coveragePct: MaybeNumber;
  volumeHands: MaybeNumber;
  amountYuan: MaybeNumber;
  previousDate: string | null;
  previousDateSource?: "trade_cal" | "consecutive_traded_dates" | "mixed" | null;
  previousQuoted?: MaybeNumber;
  previousAmountYuan: MaybeNumber;
  previousVolumeHands: MaybeNumber;
  points: {
    time: string;
    amountYuan: MaybeNumber;
    volumeHands: MaybeNumber;
    previousAmountYuan: MaybeNumber;
    previousVolumeHands: MaybeNumber;
    observed: MaybeNumber;
    previousObserved?: MaybeNumber;
    missingVenueSlots?: number;
  }[];
};
export type MarketOverview = {
  tradeDate: string;
  knownAt: string;
  dataVersion: string | null;
  availableAt: string | null;
  source: string;
  indices: IndexQuote[];
  venues: Venue[];
  basis: string;
  notes: string[];
};
export type CockpitStock = {
  symbol: string;
  name?: string | null;
  quantity: MaybeNumber;
  cost: MaybeNumber;
  averageCost: MaybeNumber;
  value: MaybeNumber;
  unrealized: MaybeNumber;
  realized: MaybeNumber;
  weightPct: MaybeNumber;
  changePct: MaybeNumber;
  quote: {
    price: number | null;
    date: string;
    kind: string;
    source: string;
    quotedAt?: string | null;
  } | null;
  frameworks: { frameworkId: string; samplingPeriod: string; instanceId: string }[];
  strategies: { strategy: string; quantity: MaybeNumber; cost: MaybeNumber; sellableQuantity: MaybeNumber;
    sessionId?: string | null; sessionSource?: string | null; sessionLinkReason?: string | null;
    openingTradeId?: string | null; openingDistributionId?: string | null }[];
  monitorStatus: string | null;
  required: boolean | null;
  sessionIds: string[];
  signal: {
    kind: string;
    status: string;
    at: string;
    recordedAt?: string;
    sourceTool?: string;
    engineVersion?: string | null;
    ruleVersion?: string | null;
    evidence?: string | null;
    runId?: string;
    sessionId?: string;
    reportAvailable?: boolean;
  } | null;
  watchlisted: boolean;
};
export type CockpitPortfolio = {
  mode: AccountMode;
  asOf: string;
  knownAt: string;
  source: string;
  account: {
    cash: MaybeNumber;
    totalAssets: MaybeNumber;
    marketValue: MaybeNumber;
    positionPct: MaybeNumber;
    unrealized: MaybeNumber;
    realized: MaybeNumber;
    pnl: MaybeNumber;
    currency: string;
    openingKnown: boolean;
  };
  holdings: CockpitStock[];
  watchlist: CockpitStock[];
  alerts: {
    symbol: string; strategy?: string; revision?: string; kind: string; message: string; at: string | null;
    disclosure?: DisclosureRecord;
    announcement?: AnnouncementRecord;
    coverage?: AnnouncementData["coverage"];
  }[];
  events: {
    kind: string;
    at: string;
    symbol: string;
    sessionId: string | null;
    runId: string | null;
    status: string;
    title: string;
  }[];
};
export function initialScope(hash: string, today = shanghaiToday()) {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const day = p.get("asOf") ?? "";
  return {
    mode: (p.get("mode") === "offline" ? "offline" : "tushare") as AccountMode,
    asOf: isCalendarDate(day) && day <= today ? day : today,
    snapshot: p.get("snapshot") || undefined,
  };
}
export function livePaths(mode: AccountMode, day: string, today = shanghaiToday(), cutoff?: string) {
  const knownAt = cutoff || (day < today ? day + "T23:59:59.999999+08:00" : undefined);
  const historical = knownAt ? { knownAt } : undefined;
  return {
    market: "/api/market-monitor/cockpit/market?" + new URLSearchParams({ tradeDate: day, ...historical }),
    portfolio: "/api/cockpit/portfolio?" + new URLSearchParams({ mode, asOf: day, ...historical }),
    knownAt: historical?.knownAt,
  };
}
const decimals = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
export const numberText = (n: number | null | undefined) =>
  typeof n === "number" && Number.isFinite(n) ? decimals.format(n) : "—";
export const pct = (n: number | null | undefined, signed = false) =>
  n != null && Number.isFinite(n) ? (signed && n > 0 ? "+" : "") + numberText(n) + "%" : "—";
export const priceDirection = (n: number | null) => (n == null || n === 0 ? "" : n > 0 ? "cp-up" : "cp-down");
const momentFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
export function momentText(s?: string | null) {
  if (!s) return "—";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s))) return s;
  return momentFormat.format(new Date(s));
}
export const venueNames = { ALL: "沪深北合计", SH: "沪市", SZ: "深市", BJ: "北市" };

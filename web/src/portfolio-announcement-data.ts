import { coverageLabels, type CycleDisclosureCoverage, type DisclosureData, type DisclosureRecord } from "./portfolio-disclosure-data";

export const announcementCoverageLabels = {
  ...coverageLabels,
  empty: "已检查，区间内未返回公告",
  observed: "已检查，有公告记录",
};

export type AnnouncementRecord = Pick<DisclosureRecord,
  "id" | "cycleId" | "sessionId" | "symbol" | "strategy" | "quantity" | "annDate" | "source" | "sourceName" |
  "requestId" | "dataVersion" | "firstSeenAt" | "recordedAt" | "status" | "raw" | "availableAt" |
  "absent" | "rawDataVersion" | "rawAvailableAt" | "announcementRelation" | "priorId" | "alertId" | "relatedAlertId"
> & {
  name: string | null;
  title: string;
  url: string | null;
  recTime: string | null;
  classification: string | null;
  classificationLabel: string | null;
  severity: string | null;
};
export type AnnouncementData = Omit<DisclosureData, "records"> & { records: AnnouncementRecord[] };
export type CycleAnnouncementCoverage = CycleDisclosureCoverage;

export function announcementHref(value: string | null | undefined): string | undefined {
  if (!value || !/^https?:\/\//i.test(value) || /[\s\\\x00-\x1f\x7f]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch {
    return;
  }
}

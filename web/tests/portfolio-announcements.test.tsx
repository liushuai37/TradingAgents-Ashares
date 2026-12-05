import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AnnouncementEvidence, AnnouncementReading } from "../src/PortfolioAnnouncements";
import { CycleEvidence } from "../src/cycle/CycleEvidence";
import type { Evidence } from "../src/cycle/cycle-data";
import { announcementHref, type AnnouncementData, type AnnouncementRecord } from "../src/portfolio-announcement-data";
import PositionRisk from "../src/PositionRisk";
import { parseRisk, riskHref, riskPath } from "../src/risk-data";

const scope = { mode: "tushare" as const, symbol: "601398.SH", strategy: "验证策略 A & B" };
const cutoff = { asOf: "2026-12-02", knownAt: "2026-12-02T11:00:00Z" };
const row: AnnouncementRecord = {
  ...scope, id: "notice-v1", name: "测试发行人", title: "关于收到立案告知书的测试公告",
  url: "https://example.org/notice.pdf", recTime: "2026-12-02 15:20:00",
  sessionId: "session-2", cycleId: "position-2", quantity: 150, source: "anns_d", sourceName: "测试回执",
  requestId: "req-2", dataVersion: "archive-v1", annDate: "2026-12-02",
  raw: { title: "关于收到立案告知书的测试公告" }, classification: "investigation",
  classificationLabel: "发行人立案调查公告待复核", severity: "review", status: "alert",
  firstSeenAt: "2026-12-02T08:21:00Z", recordedAt: "2026-12-02T08:30:00Z",
  priorId: null, alertId: "alert-2", relatedAlertId: null,
};
const data: AnnouncementData = {
  ...scope, ...cutoff, cycleId: row.cycleId, sessionId: row.sessionId,
  quantity: 150, positionVerified: true, state: "observed", stateReason: null, nextOffset: null,
  coverage: { source: "anns_d", state: "observed", reason: null, from: "2026-11-02", to: cutoff.asOf,
    checkedAt: cutoff.knownAt, firstSeenAt: row.firstSeenAt, dataVersion: "archive-v1", count: 1 },
  records: [row],
};

test("announcement evidence preserves the original headline, issuer, separate dates and public source", () => {
  const html = renderToStaticMarkup(<AnnouncementReading data={data} />);
  for (const value of [row.title, row.symbol, row.name!, row.classificationLabel!, row.annDate, row.recTime!,
    row.recordedAt, row.firstSeenAt, cutoff.knownAt, "核对公告原始行与版本", row.source, row.requestId!,
    row.dataVersion, row.sessionId!, "返回 1 行", "重大公告提醒", 'href="' + row.url + '"', 'rel="noopener noreferrer"'])
    expect(html).toContain(value);
  expect(html).not.toContain("审计意见");

  for (const url of ["javascript:alert(1)", "data:text/html,testing", "//example.org/pdf", "/blank",
    "https://user:pass@example.org/doc", "https://a.example\\path.pdf", "https://example.org/a\u0000b", null]) {
    expect(announcementHref(url)).toBeUndefined();
    expect(renderToStaticMarkup(<AnnouncementEvidence record={{ ...row, url }} />)).not.toContain("打开公告原文");
  }
  expect(announcementHref("http://example.org/a.pdf")).toBe("http://example.org/a.pdf");
});

test("negative source coverage never presents an access failure as a successful empty result", () => {
  for (const [state, message] of [
    ["empty", "区间内未返回公告"], ["unconfigured", "采集来源未配置"], ["unauthorized", "来源未授权"],
    ["failed", "采集失败"], ["waiting", "等待首次核验"], ["no_position", "该策略无持仓"], ["stale", "来源覆盖已过期"],
  ] as const) {
    const count = state === "empty" ? 0 : null;
    const html = renderToStaticMarkup(<AnnouncementReading data={{ ...data, state, records: [],
      coverage: { ...data.coverage, state, count } }} />);
    expect(html).toContain(message);
    expect(html.includes("返回 0 行")).toBe(state === "empty");
  }
});

test("strategy links retain account, return location, server paging and both history cutoffs", () => {
  const frozen = { ...scope, cutoff };
  const back = "#view=monitor&snapshot=before";
  const hash = riskHref(frozen, back, "announcements");
  const params = new URLSearchParams(hash.slice(1));
  expect(parseRisk(params)).toEqual(frozen);
  expect(params.get("back")).toBe(back);
  expect(params.get("section")).toBe("announcements");
  const url = new URL(riskPath(frozen, 20, "announcements"), "http://localhost");
  expect(url.pathname).toBe("/api/research/portfolio/announcements");
  expect(Object.fromEntries(url.searchParams)).toEqual({ ...scope, ...cutoff, limit: "20", offset: "20" });
  for (const route of [hash, hash.replace("section=", "focus=")]) {
    const html = renderToStaticMarkup(<PositionRisk hash={route} />);
    expect(html).toContain("正在核对公告");
    expect(html).not.toContain("正在核对审计披露");
  }
});

test("session review discloses the independently frozen announcement and audit coverage", () => {
  const cycle = { symbol: row.symbol, strategy: row.strategy, cycleId: row.cycleId, sessionId: row.sessionId!,
    openedAt: row.firstSeenAt, closedAt: null, coverage: { ...data.coverage, state: "empty" as const, count: 0 } };
  const e: Evidence = { runs: [], signals: [], frameworks: [], materials: [], observations: [], trades: [], cockpits: [],
    disclosureCoverage: [{ ...cycle, coverage: { ...cycle.coverage, source: "fina_audit", state: "unauthorized" } }],
    announcementCoverage: [cycle], monitorAlerts: [
      { day: row.annDate, kind: "announcement_investigation", message: "测试提醒", riskEvidence: { announcement: row } },
      { day: row.annDate, kind: "announcement_stale", message: "测试覆盖提醒", riskEvidence: { announcementCoverage: cycle } },
    ] };
  const html = renderToStaticMarkup(<CycleEvidence sid={row.sessionId!} evidence={e} />);
  for (const value of ["各持仓周期的公告采集覆盖", "各持仓周期的审计披露覆盖", "来源未授权", "区间内未返回公告",
    "查看当时留存的公告证据", "查看当时留存的公告采集覆盖", row.url!, row.title, row.cycleId])
    expect(html).toContain(value);
  expect(html).not.toContain("区间内未返回审计记录");
});

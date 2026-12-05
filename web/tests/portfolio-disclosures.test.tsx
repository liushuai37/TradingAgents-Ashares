import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DisclosureEvidence, DisclosureReading } from "../src/PortfolioDisclosures";
import { CycleEvidence } from "../src/cycle/CycleEvidence";
import type { Evidence } from "../src/cycle/cycle-data";
import type { CycleDisclosureCoverage } from "../src/portfolio-disclosure-data";
import type { DisclosureData, DisclosureRecord } from "../src/portfolio-disclosure-data";
import { inRiskScope, parseRisk, riskHref, riskPath } from "../src/risk-data";

const scope = { mode: "tushare" as const, symbol: "601398.SH", strategy: "审计 & 复核" };
const cutoff = { asOf: "2026-12-02", knownAt: "2026-12-02T09:00:00.000000Z" };
const record: DisclosureRecord = {
  id: "audit-current",
  sessionId: "sid",
  cycleId: "holding-1",
  symbol: scope.symbol,
  strategy: scope.strategy,
  quantity: 100,
  source: "fina_audit",
  sourceName: "测试数据源",
  dataVersion: "version-2",
  annDate: "2026-05-05",
  annPrecision: "day",
  endDate: "2025-12-31",
  raw: { audit_result: "无法表示意见", audit_agency: "原始行中的机构" },
  opinion: "无法表示意见",
  classification: "disclaimer",
  status: "revised",
  firstSeenAt: "2026-12-01T08:00:00Z",
  recordedAt: "2026-12-02T08:30:00Z",
  priorId: "audit-prior",
  alertId: "alarm",
  relatedAlertId: "prior-alarm",
};
const data: DisclosureData = {
  ...scope,
  ...cutoff,
  cycleId: "holding-1",
  sessionId: "sid",
  quantity: 100,
  positionVerified: true,
  state: "observed",
  stateReason: null,
  coverage: {
    state: "observed",
    reason: null,
    source: "fina_audit",
    from: "2025-10-29",
    to: cutoff.asOf,
    checkedAt: cutoff.knownAt,
    firstSeenAt: record.firstSeenAt,
    dataVersion: "version-2",
    count: 1,
  },
  records: [record],
  nextOffset: null,
};

test("coverage distinguishes an empty successful read, missing access, and a normal opinion", () => {
  for (const [state, text] of [
    ["empty", "区间内未返回审计记录"],
    ["waiting", "等待首次核验"],
    ["offline", "离线账户未采集"],
    ["no_position", "该策略无持仓"],
    ["unauthorized", "来源未授权"],
    ["failed", "采集失败"],
    ["unconfigured", "采集来源未配置"],
    ["stale", "来源覆盖已过期"],
  ] as const) {
    const html = renderToStaticMarkup(
      <DisclosureReading
        data={{
          ...data,
          state,
          coverage: { ...data.coverage, state, count: state === "empty" ? 0 : null },
          records: [],
        }}
      />,
    );
    expect(html).toContain(text);
    expect(html).not.toContain("未命中监控条件");
    if (state === "empty") expect(html).toContain("返回 0 行");
  }
  const normal = { ...record, status: "baseline", classification: null, opinion: "标准无保留意见" } as const;
  const html = renderToStaticMarkup(<DisclosureReading data={{ ...data, records: [normal] }} />);
  expect(html).toContain("此版意见未命中监控条件");
  expect(html).not.toContain("严重意见提醒");
});

test("amendments and withdrawn opinions retain original day precision, receipt time, raw row and version lineage", () => {
  const html = renderToStaticMarkup(<DisclosureEvidence record={record} />);
  for (const part of [
    record.annDate,
    "精确到日",
    record.endDate,
    record.firstSeenAt,
    record.recordedAt,
    "意见修订",
    "系统首次可见",
    "持仓记录时间",
    "命中严重审计意见",
    record.dataVersion,
    record.priorId!,
    record.relatedAlertId!,
    "原始行中的机构",
    record.cycleId,
    "查看所属持仓会话",
  ])
    expect(html).toContain(part);
  const withdrawn = renderToStaticMarkup(
    <DisclosureEvidence
      record={{ ...record, classification: null, opinion: "标准无保留意见", status: "withdrawn" }}
    />,
  );
  expect(withdrawn).toContain("撤回原提醒");
  expect(withdrawn).toContain(record.relatedAlertId!);
  const base = renderToStaticMarkup(
    <DisclosureEvidence
      record={{ ...record, status: "baseline", classification: "adverse", opinion: "否定意见" }}
    />,
  );
  expect(base).toContain("持仓基线");
  expect(base).not.toContain("严重意见提醒");
});

test("a missing row preserves the previous raw version and risk time until the source confirms its return", () => {
  const original = {
    ...record,
    rawDataVersion: "prior-archive",
    rawAvailableAt: record.firstSeenAt,
    riskSince: record.firstSeenAt,
    announcementRelation: "same_day" as const,
  };
  const missing = renderToStaticMarkup(
    <DisclosureEvidence record={{ ...original, status: "missing", absent: true }} />,
  );
  for (const value of [
    "本次来源未返回，待核实",
    "上次重大意见待核实",
    "上次原始行版本",
    "prior-archive",
    "本次查询版本",
    record.dataVersion,
    "先后未知",
    "原重大意见首次提示",
  ])
    expect(missing).toContain(value);
  expect(missing).not.toContain("撤回原提醒");
  const restored = renderToStaticMarkup(<DisclosureEvidence record={{ ...original, status: "restored" }} />);
  expect(restored).toContain("来源重新返回原意见");
  expect(restored).toContain(record.relatedAlertId!);
});

test("portfolio scopes, paginated queries and frozen session evidence keep their origin", () => {
  const frozen = { ...scope, cutoff };
  const params = new URLSearchParams(riskHref(frozen, "#view=monitor&snapshot=s", "disclosures").slice(1));
  expect(params.get("section")).toBe("disclosures");
  expect(parseRisk(params)).toEqual(frozen);
  const q = new URL(riskPath(frozen, 20, "disclosures"), "http://localhost");
  expect(q.pathname).toBe("/api/research/portfolio/disclosures");
  expect(Object.fromEntries(q.searchParams)).toEqual({ ...scope, ...cutoff, offset: "20", limit: "20" });
  for (const change of [
    { symbol: "600000.SH" },
    { mode: "offline" as const },
    { strategy: "另一个策略" },
    { knownAt: "2026-12-02T10:00:00Z" },
  ])
    expect(inRiskScope({ ...data, ...change }, frozen)).toBe(false);
  const html = renderToStaticMarkup(
    <CycleEvidence
      sid="sid"
      evidence={{
        runs: [],
        signals: [],
        frameworks: [],
        materials: [],
        observations: [],
        trades: [],
        cockpits: [],
        monitorAlerts: [
          {
            kind: "disclosure_disclaimer",
            day: cutoff.asOf,
            message: "审计订正",
            riskEvidence: { disclosure: record },
          },
        ],
      }}
    />,
  );
  for (const value of ["查看当时留存的审计披露", "原始行中的机构", "version-2", "audit-prior"])
    expect(html).toContain(value);
  expect(html).not.toContain("/portfolio/disclosures");
});

test("a review separates receipts per holding period, no receipt, and the single failed-source warning", () => {
  const period: CycleDisclosureCoverage = {
    cycleId: "lot-empty",
    sessionId: "sid",
    symbol: scope.symbol,
    strategy: "复核甲",
    openedAt: "2026-11-20T02:00:00Z",
    closedAt: "2026-12-02T07:00:00Z",
    coverage: {
      ...data.coverage,
      state: "empty",
      count: 0,
      dataVersion: "empty-receipt",
      availableAt: record.firstSeenAt,
      checkedAt: "2026-11-25T00:20:00Z",
      linkedAt: "2026-11-25T00:20:05Z",
    },
  };
  const missing: CycleDisclosureCoverage = {
    ...period,
    cycleId: "lot-unverified",
    closedAt: null,
    coverage: {
      ...data.coverage,
      state: "unverified",
      from: null,
      to: null,
      count: null,
      checkedAt: null,
      firstSeenAt: null,
      dataVersion: null,
    },
  };
  const failed: CycleDisclosureCoverage = {
    ...period,
    cycleId: "lot-denied",
    strategy: "复核乙",
    coverage: {
      ...data.coverage,
      state: "unauthorized",
      reason: "此时无权限",
      count: null,
      firstSeenAt: null,
      dataVersion: null,
    },
  };
  const evidence: Evidence = {
    runs: [],
    signals: [],
    frameworks: [],
    materials: [],
    observations: [],
    cockpits: [],
    trades: [
      { id: "trade", date: cutoff.asOf, time: "10:00", side: "buy", quantity: 100, price: 9, fees: 0 },
    ],
    disclosureCoverage: [period, missing, failed],
    monitorAlerts: [
      {
        source: "disclosure_coverage",
        kind: "disclosure_unauthorized",
        day: cutoff.asOf,
        strategy: failed.strategy,
        message: "当时无法采集",
        riskEvidence: { disclosureCoverage: failed },
      },
    ],
  };
  const html = renderToStaticMarkup(<CycleEvidence sid="sid" evidence={evidence} />);
  for (const text of [
    "各持仓周期的审计披露覆盖（3）",
    "返回 0 行",
    "empty-receipt",
    period.coverage.checkedAt!,
    period.coverage.linkedAt!,
    "未留存采集回执",
    "来源未授权",
    "截至复盘时仍持仓",
    period.closedAt!,
    "采集覆盖提醒",
    "风险提示（1）",
  ])
    expect(html).toContain(text);
  expect(html.match(/lot-denied/g)).toHaveLength(1);
  expect(html.match(/最近核验/g)).toHaveLength(2);
  expect(html).not.toContain("查看触发时规则和证据");
  expect(html).not.toContain("查看当时留存的审计披露");
  const old = renderToStaticMarkup(
    <CycleEvidence sid="sid" evidence={{ ...evidence, disclosureCoverage: undefined, monitorAlerts: [] }} />,
  );
  expect(old).toContain("该次复盘未留存各持仓周期的审计披露覆盖");
  expect(old).not.toContain("各持仓周期的审计披露覆盖（");
});

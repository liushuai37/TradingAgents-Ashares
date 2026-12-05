import assert from "node:assert/strict";
import { test } from "node:test";
import { disclosureReader, validateDisclosures } from "../src/web/extensions/position-disclosures.js";

const asOf = "2026-12-02",
  at = asOf + "T10:01:00+08:00";
const scope = { sessionId: "session-a", anchor: "run-a", mode: "tushare", symbol: "601398.SH", asOf };
const raw = {
  ts_code: scope.symbol,
  ann_date: "20260415",
  end_date: "20251231",
  audit_result: "否定意见",
  audit_agency: "测试机构",
};
const dataVersion = "1".repeat(64);
const record = {
  id: "r",
  mode: "tushare",
  cycleId: "buy",
  sessionId: scope.sessionId,
  symbol: scope.symbol,
  strategy: "策略",
  quantity: 100,
  requestId: "audit-request",
  availableAt: at,
  priorClassification: null,
  absent: false,
  source: "fina_audit",
  sourceName: "测试来源",
  dataVersion,
  annDate: "2026-04-15",
  annPrecision: "day",
  endDate: "2025-12-31",
  raw,
  opinion: raw.audit_result,
  classification: "adverse",
  status: "baseline",
  firstSeenAt: at,
  recordedAt: at,
  priorId: null,
  alertId: null,
  relatedAlertId: null,
};
const coverage = {
  state: "observed",
  reason: null,
  source: "fina_audit",
  from: "2025-01-01",
  to: asOf,
  checkedAt: at,
  firstSeenAt: at,
  dataVersion,
  count: 1,
};
const input = {
  ...scope,
  anchorRunId: scope.anchor,
  strategy: record.strategy,
  knownAt: at,
  cycleId: record.cycleId,
  quantity: 100,
  positionVerified: true,
  state: "observed",
  stateReason: null,
  coverage,
  records: [record],
  nextOffset: null,
};

test("annual audit source rows, dates and revisions stay within the authorized position and knowledge boundary", () => {
  function validate(data: unknown) {
    const page = disclosureReader.output.parse(data);
    validateDisclosures(page, scope, record.strategy, asOf);
    return page;
  }
  assert.deepEqual(validate(input).records[0]?.raw, raw);
  for (const status of ["missing", "restored"]) {
    const rawVersion = "b".repeat(64);
    const row = {
      ...record,
      status,
      absent: status === "missing",
      rawDataVersion: rawVersion,
      rawAvailableAt: at,
      riskSince: at,
    };
    assert.deepEqual(validate({ ...input, records: [row] }).records[0], row);
  }
  for (const override of [
    { strategy: "其他策略" },
    { cycleId: "new" },
    { sessionId: "foreign" },
    { annDate: "2026-12-03" },
    { firstSeenAt: "2026-12-02T10:01:00.000001+08:00" },
    { recordedAt: "2026-12-02T10:01:01+08:00" },
    { rawAvailableAt: "2026-12-02T10:01:00.000001+08:00" },
    { raw: { ...raw, ts_code: "000001.SZ" } },
    { raw: { ...raw, ann_date: "20260501" } },
    { raw: { ...raw, audit_result: "无保留意见" } },
  ])
    assert.throws(() => validate({ ...input, records: [{ ...record, ...override }] }));
  for (const override of [
    { mode: "offline" },
    { cycleId: null },
    { coverage: { ...coverage, to: "2026-12-03" } },
    { coverage: { ...coverage, linkedAt: "2026-12-02T10:01:00.000001+08:00" } },
    { coverage: { ...coverage, checkedAt: "2026-12-02T10:01:00.000001+08:00" } },
  ])
    assert.throws(() => validate({ ...input, ...override }));
});

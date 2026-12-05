import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { dynamicExitTools, exitDraftInput, validateExitPage } from "../src/web/extensions/dynamic-exit.js";

const instance = "a".repeat(64);
const stateId = "b".repeat(64);
const revision = "c".repeat(64);
const day = "2026-12-02";
const at = day + "T15:05:00+08:00";
const scope = { sessionId: "session-a", anchor: "run-b", asOf: day, mode: "tushare", symbol: "601398.SH" };
const ref = {
  runId: "run-a",
  sessionId: scope.sessionId,
  mode: scope.mode,
  symbol: scope.symbol,
  instanceId: instance,
  evidenceId: "e2",
  stateId,
  observationId: stateId,
  reportDigest: revision,
  runDate: day,
  asOf: day,
  reportedAt: at,
  dataVersion: revision,
  ruleVersion: "turtle-long-close/1",
};
const scopeFields = {
  sessionId: scope.sessionId,
  anchorRunId: scope.anchor,
  mode: scope.mode,
  symbol: scope.symbol,
  asOf: day,
  knownAt: at,
  strategy: "突破",
  cycleId: "trade-a",
  nextOffset: null,
};

test("exit report evidence is bound to the same account, instance, session and knowledge time", () => {
  const parse = (items: unknown[]) =>
    dynamicExitTools.query_exit_sources.output.parse({ ...scopeFields, instanceId: instance, items });
  const check = (items: unknown[]) => validateExitPage(parse(items), scope, "突破", day, instance);
  check([ref]);
  for (const overrides of [
    { mode: "offline" },
    { symbol: "600519.SH" },
    { sessionId: "other" },
    { instanceId: revision },
    { runDate: "2026-12-03" },
    { reportedAt: "2026-12-02T15:05:00.000001+08:00" },
    { evidenceId: "../other" },
  ]) {
    assert.throws(() => check([{ ...ref, ...overrides }]));
  }
  assert.throws(() => validateExitPage({ ...parse([ref]), cycleId: null }, scope, "突破", day, instance));
  assert.throws(() => validateExitPage(parse([ref]), scope, "其他策略", day, instance));
});

test("archived evaluations must belong to the current authorized holding and use visible observations", () => {
  const ev = {
    id: "ev-a",
    sessionId: scope.sessionId,
    cycleId: "trade-a",
    instanceId: instance,
    condition: "channel_exit",
    checkedAt: at,
    asOf: day,
    revision,
    state: "no_match",
    reason: null,
    alertId: null,
    event: null,
    observation: {
      asOf: day,
      stateId,
      dataVersion: revision,
      ruleVersion: "turtle-long-close/1",
      availableAt: at,
    },
  };
  const check = (overrides: object) => {
    const page = dynamicExitTools.query_dynamic_exit.output.parse({
      ...scopeFields,
      choices: [],
      rule: null,
      quantity: 100,
      positionVerified: true,
      revision,
      state: "no_match",
      stateReason: null,
      lastEvaluation: { ...ev, ...overrides },
      history: [],
    });
    validateExitPage(page, scope, "突破", day);
    return page.lastEvaluation;
  };
  check({});
  assert.deepEqual(check({ unverifiedDays: [day] })?.unverifiedDays, [day]);
  for (const invalid of [
    { sessionId: "other" },
    { cycleId: "sold-out" },
    { revision: stateId },
    { asOf: "2026-12-03" },
    { unverifiedDays: ["2026-12-03"] },
    { observation: { ...ev.observation, availableAt: "2026-12-03T09:30:00+08:00" } },
  ])
    assert.throws(() => check(invalid));
  const draft = {
    strategy: "突破",
    instanceId: instance,
    condition: "channel_exit",
    reason: "人工明确指示",
    expectedRevision: revision,
  };
  assert.ok(exitDraftInput.safeParse(draft).success);
  const report = { ...draft, reason: undefined, sourceRunId: "a63fb534-6951-46f5-aab7-101a01fbc2cd" };
  assert.ok(exitDraftInput.safeParse(report).success);
  assert.ok(!z.toJSONSchema(exitDraftInput).required?.includes("reason"));
  for (const override of [
    { condition: "sell_at_market" },
    { reason: "" },
    { reason: undefined, condition: null, instanceId: null },
    { sourceEvidenceId: "e1" },
    { symbol: "600519.SH" },
    { source: { reportDigest: stateId } },
  ])
    assert.equal(exitDraftInput.safeParse({ ...draft, ...override }).success, false);
});

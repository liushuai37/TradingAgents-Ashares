import assert from "node:assert/strict";
import { test } from "node:test";
import { type ConsoleSettings, depthSteps, submissionIntent } from "../src/research-config";
import { sample } from "../src/task-data";

test("depth labels display the tightest active step budget", () => {
  const settings: ConsoleSettings = {
    defaults: { defaultMode: "offline", defaultDepth: "deep", defaultModel: null, maxSteps: null },
    depthCaps: { quick: 6, standard: 15, deep: null },
    serverMaxSteps: 24,
    serverModel: null,
    profiles: [],
    engineVersion: "1.0.0",
    tushareConfigured: false,
  };
  assert.equal(depthSteps(settings, "quick"), 6);
  assert.equal(depthSteps(settings, "standard", 3), 3);
  assert.equal(depthSteps(settings, "deep"), 24);
});

test("network retries keep the same key, changed requests get a new key", () => {
  const first = submissionIntent(sample);
  const retry = submissionIntent({ ...sample, question: `  ${sample.question}  ` }, first);
  assert.equal(retry.key, first.key);
  const live = submissionIntent(
    { ...sample, mode: "tushare", modelProfile: "openai/demo", depth: "quick" },
    retry,
  );
  assert.notEqual(live.key, retry.key);
  assert.equal(JSON.parse(live.body).depth, "quick");
  const offline = submissionIntent({ ...sample, modelProfile: "openai/demo", depth: "quick" }, live);
  assert.deepEqual(JSON.parse(offline.body), sample);
});

test("research submits the selected comparison ID and retains its idempotency scope", () => {
  const first = submissionIntent({ ...sample, comparisonId: "snapshot-one" });
  assert.equal(JSON.parse(first.body).comparisonId, "snapshot-one");
  assert.notEqual(submissionIntent({ ...sample, comparisonId: "snapshot-two" }, first).key, first.key);
  assert.equal(submissionIntent({ ...sample, comparisonId: "snapshot-one" }, first).key, first.key);
});

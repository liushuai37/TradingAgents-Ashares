import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event, EventEnvelope } from "../../src/contracts/events";
import { meetingExcerpt, pixelMeeting } from "../src/pixel-state";

function row(seq: number, event: Event, run?: string, parent?: string): EventEnvelope {
  return {
    v: 1,
    seq,
    event,
    run,
    parent,
    ts: new Date(1720000000000 + seq * 1000).toISOString(),
    session: "s1",
  };
}
const lead = "r0";
const quant = "r1";
const begin = row(1, { type: "agent.started", agent: "main", model: "offline", tier: "deep" }, lead);
const second = row(
  2,
  { type: "agent.started", agent: "quant", label: "量化研究", model: "offline", tier: "quick" },
  quant,
  lead,
);
const question = row(
  3,
  { type: "question.asked", questions: [{ header: "口径", question: "需要哪个区间？" }] },
  quant,
);
const tool = row(
  4,
  { type: "tool.completed", call: "c1", chars: 10, summary: "观测到五条日线", evidence: "e1" },
  lead,
);
const answer = "# 量价报告\n\n五条日线覆盖所选区间。[e1]";
const report = row(5, { type: "agent.completed", report: answer }, lead);
const finish = row(6, {
  type: "turn.completed",
  answer,
  durationMs: 1000,
  usage: { inputTokens: 0, outputTokens: 0 },
});

test("only actual runs sit down; ordered public utterances and tool evidence stay attributable during replay", () => {
  assert.deepEqual(pixelMeeting([], "running").seats, []);
  const before = pixelMeeting([question, begin, second, question], "running");
  assert.deepEqual(
    before.seats.map((s) => [s.run, s.label]),
    [
      [lead, "主研究 Agent"],
      [quant, "量化研究"],
    ],
  );
  assert.deepEqual(
    before.entries.map((e) => e.seq),
    [1, 2, 3],
  );
  assert.equal(before.speakerRun, quant);
  assert.equal(before.bubble, "需要哪个区间？");
  assert.equal(before.entries.at(-1)?.actor, "量化研究");
  const after = pixelMeeting([begin, second, question, tool], "running");
  assert.equal(after.speakerRun, undefined);
  assert.equal(after.bubble, undefined);
  assert.deepEqual(after.entries.at(-1)?.evidence, "e1");
  assert.equal(after.entries.at(-1)?.kind, "tool");
});

test("the last answer appears once, and a completed turn with missing agent endings claims no completion for those seats", () => {
  const frame = pixelMeeting([begin, second, report, finish], "running");
  assert.equal(frame.status, "succeeded");
  assert.deepEqual(
    frame.seats.map((s) => s.status),
    ["completed", "unconfirmed"],
  );
  assert.equal(frame.speakerRun, lead);
  assert.equal(frame.bubble, "五条日线覆盖所选区间。[e1]");
  assert.equal(frame.entries.filter((e) => e.text === answer).length, 1);
  assert.equal(frame.entries.at(-1)?.kind, "report");
});

test("private deltas never enter the scene, and failure or cancellation freezes all unfinished runs", () => {
  const failed = row(4, { type: "turn.failed", error: { kind: "failed", message: "中断" } });
  const privateDelta = row(3, { type: "model.reasoning.delta", text: "PRIVATE" }, quant);
  const frame = pixelMeeting([begin, second, privateDelta, failed], "running");
  assert.equal(frame.status, "failed");
  assert.deepEqual(
    frame.seats.map((s) => s.status),
    ["interrupted", "interrupted"],
  );
  assert.equal(frame.entries.at(-1)?.text, "中断");
  assert.equal(frame.entries.at(-1)?.kind, "error");
  assert.equal(JSON.stringify(frame).includes("PRIVATE"), false);
  assert.equal(pixelMeeting([begin, row(2, { type: "turn.cancelled" })], "running").status, "cancelled");
  assert.equal(pixelMeeting([begin], "failed").seats[0]?.status, "interrupted");
  const disconnected = pixelMeeting([begin, second, question], "failed");
  assert.equal(disconnected.speakerRun, undefined);
  assert.equal(disconnected.entries.at(-1)?.text, "需要哪个区间？");
});

test("only real, nonblank public output can produce a bubble, including capped reports and published plans", () => {
  const plan = row(3, { type: "plan.updated", steps: [{ status: "active", text: "检查收入" }] }, quant);
  const frame = pixelMeeting([begin, second, plan], "running");
  assert.equal(frame.speakerRun, quant);
  assert.match(frame.bubble ?? "", /检查收入/);
  const blank = row(4, { type: "agent.completed", report: " " }, lead);
  assert.equal(pixelMeeting([begin, blank], "succeeded").speakerRun, undefined);
  const cap = row(4, { type: "agent.capped", cap: "time" }, quant);
  assert.equal(pixelMeeting([begin, second, cap], "running").entries.at(-1)?.kind, "activity");
  const draft = "初步结论".repeat(30);
  const capped = row(4, { type: "agent.capped", cap: "time", report: draft }, quant);
  const partial = pixelMeeting([begin, second, capped], "running");
  assert.equal(partial.seats[1]?.status, "capped");
  assert.equal(partial.speakerRun, quant);
  assert.equal(Array.from(partial.bubble ?? "").length, 32);
  assert.ok(partial.bubble?.endsWith("…"));
  assert.equal(partial.entries.at(-1)?.text, draft);
  assert.equal(pixelMeeting([plan], "running").seats.length, 0);
  assert.equal(pixelMeeting([plan], "running").speakerRun, undefined);
  assert.equal(pixelMeeting([finish], "succeeded").entries[0]?.text, answer);
  assert.equal(pixelMeeting([finish], "succeeded").speakerRun, undefined);
});

test("a capped main report, a child reporting first, and a tool summary retain their distinct authorship", () => {
  const cap = row(4, { type: "agent.capped", cap: "steps", report: answer }, lead);
  const frame = pixelMeeting(
    [
      row(0, { type: "session.started", version: "1", model: "offline" }),
      { ...second, seq: 1 },
      { ...begin, seq: 2 },
      cap,
      finish,
    ],
    "running",
  );
  assert.equal(frame.speakerRun, lead);
  assert.equal(frame.entries.length, 4);
  assert.equal(frame.entries.at(-1)?.text, "");
  const summary = row(4, { type: "tool.completed", call: "c", summary: answer, chars: 10 }, lead);
  const afterTool = pixelMeeting([begin, summary, finish], "running");
  assert.equal(afterTool.entries.at(-1)?.text, answer);
  const other = pixelMeeting([begin, question], "running");
  assert.equal(other.speakerRun, undefined);
  assert.equal(other.entries.at(-1)?.actor, quant);
});

test("the bubble shows an exact thirty-two-character line and can fall back to a heading-only output", () => {
  for (const report of ["调".repeat(32), "# 唯一标题"]) {
    const frame = pixelMeeting([begin, row(2, { type: "agent.completed", report }, lead)], "running");
    assert.equal(frame.bubble, report);
  }
});

test("speech excerpts prefer complete source sentences and clauses and never split dates or closing prices", () => {
  const opening = "合成样本中，2026-11-16 收盘 100.00 元";
  assert.equal(
    meetingExcerpt(`# 行情摘要\n\n${opening}，2026-11-20 收盘 105.00 元，区间涨跌幅为 5.00%。[e1]`),
    opening,
  );
  assert.equal(
    meetingExcerpt("第一条已核实。接下来还要检查这一时期的成交量、价格变化、行业轮动等信息，作为研究依据。"),
    "第一条已核实。",
  );
  for (const value of ["2026-11-20", "1,234.56 元", "￥1,234.56"]) {
    const prefix = "测".repeat(27);
    assert.equal(meetingExcerpt(`${prefix}${value}以及其他观察数据需要进一步核实`), `${prefix}…`);
  }
  const edge = `${"测".repeat(21)}2026-11-20`;
  assert.equal(meetingExcerpt(`${edge}及其他信息`), `${edge}…`);
  const longAmount = `￥${"1".repeat(34)}.00 元`;
  assert.equal(meetingExcerpt(`${longAmount}的名义金额`), `${longAmount}…`);
  assert.equal(meetingExcerpt(""), "");
});

test("a seated participant's name is not repeated as a technical start detail", () => {
  const frame = pixelMeeting([begin, second], "running");
  assert.deepEqual(
    frame.entries.map((row) => [row.actor, row.text]),
    [
      ["主研究 Agent", ""],
      ["量化研究", ""],
    ],
  );
});

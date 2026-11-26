import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Event, EventEnvelope } from "../../src/contracts/events";
import { ResearchFlow } from "../src/ResearchFlow";

function record(seq: number, event: Event, run?: string, parent?: string): EventEnvelope {
  return {
    v: 1,
    session: "s1",
    seq,
    ts: new Date(1700000000000 + seq * 125).toISOString(),
    run,
    parent,
    event,
  };
}
const main = "t1.main";
const child = "t1.quant.1";
const usage = { inputTokens: 40, outputTokens: 10 };
const collected = [
  record(0, { type: "agent.started", agent: "main", tier: "deep", model: "test-model" }, main),
  record(
    1,
    { type: "tool.called", name: "run_agent", kind: "agent", call: "shared", label: "quant", args: {} },
    main,
  ),
  record(
    2,
    {
      type: "agent.started",
      agent: "quant",
      label: "量化分析",
      tier: "quick",
      model: "quick-model",
      call: "shared",
    },
    child,
    main,
  ),
  record(
    3,
    {
      type: "tool.called",
      name: "price_history",
      kind: "data",
      call: "shared",
      label: "600519.SH",
      args: {},
    },
    child,
    main,
  ),
  record(
    4,
    {
      type: "tool.completed",
      call: "shared",
      summary: "5 daily bars",
      chars: 40,
      evidence: "e7",
      source: "Tushare",
      asOf: "2026-11-20",
    },
    child,
    main,
  ),
  record(5, { type: "agent.completed", report: "量化输出" }, child, main),
  record(
    6,
    {
      type: "tool.completed",
      call: "shared",
      summary: "量化分析完成",
      chars: 16,
      evidence: "e8",
      source: "量化分析",
    },
    main,
  ),
  record(7, { type: "agent.completed", report: "研究结束" }, main),
  record(8, {
    type: "turn.completed",
    durationMs: 1500,
    answer: "收盘价 [e7]",
    usage,
    sources: [{ n: 1, id: "e7", tool: "price_history", label: "600519.SH", source: "Tushare" }],
  }),
];

function view(events: EventEnvelope[], status: "running" | "succeeded" | "failed") {
  return renderToStaticMarkup(<ResearchFlow events={events} status={status} onEvidence={() => {}} />);
}

test("parallel run-local call ids keep each result under its agent and link the actual report citation", () => {
  const page = view([...collected, collected[4]], "succeeded");
  assert.match(page, /查看证据 e7/);
  assert.match(page, /查看证据 e8/);
  assert.match(page, /报告引用 \[1\]/);
  assert.match(page, /行情日线/);
  assert.match(page, /5 daily bars/);
  assert.match(page, /Tushare/);
  assert.match(page, /1\.5 秒/);
  assert.equal(page.match(/查看证据 e7/g)?.length, 1);
  assert.match(page, /data-run="t1\.quant\.1"[^>]*data-parent="t1\.main"/);
});

test("interrupted research and missing events do not claim completion or invent evidence", () => {
  const failed = view(collected.slice(0, 4), "failed");
  assert.match(failed, /已中断/);
  assert.doesNotMatch(failed, /查看证据|报告引用/);
  const empty = view([], "running");
  assert.match(empty, /等待研究事件/);
  assert.doesNotMatch(empty, /主研究 Agent/);
});

test("the timing plot uses the recorded shared clock and includes only finished intervals", () => {
  const page = view(collected, "succeeded");
  assert.match(page, /节点耗时/);
  assert.match(page, /距首个节点 375 毫秒开始，耗时 125 毫秒/);
  assert.doesNotMatch(view(collected.slice(0, 4), "running"), /节点耗时/);
});

test("tool failure stays visible after a successful turn and does not produce an evidence link", () => {
  const failure = record(
    4,
    { type: "tool.failed", call: "shared", error: { kind: "data_no_data", message: "研究日无报价" } },
    child,
    main,
  );
  const page = view([...collected.slice(0, 4), failure, ...collected.slice(5, 8)], "succeeded");
  assert.match(page, /研究日无报价/);
  assert.match(page, /失败/);
  assert.doesNotMatch(page, /查看证据 e7/);
});

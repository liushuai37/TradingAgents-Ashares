import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PixelOffice } from "../src/PixelOffice";
import type { PixelFrame } from "../src/pixel-state";

const empty: PixelFrame = { status: "running", entries: [], seats: [] };
const question = "这次价格变化有哪些已记录的证据？";
function render(frame: PixelFrame) {
  return renderToStaticMarkup(<PixelOffice question={question} frame={frame} />);
}

test("the vacant room displays the actual agenda before any participant arrives", () => {
  const room = render(empty);
  assert.ok(room.includes(question));
  assert.ok(room.includes("等待研究员入席"));
  assert.doesNotMatch(room, /data-run=/);
});

test("a terminal task with no recorded participant does not continue to wait", () => {
  for (const status of ["failed", "succeeded"] as const) {
    const room = render({ ...empty, status });
    assert.ok(room.includes("未记录参会者"));
    assert.doesNotMatch(room, /等待研究员入席/);
  }
});

test("only the recorded speaker owns a bubble and other participants remain seated", () => {
  const room = render({
    ...empty,
    seats: [
      { run: "root", label: "主研究员", status: "running" },
      { run: "child", label: "估值分析", status: "running" },
    ],
    speakerRun: "child",
    bubble: "我已核对当日估值。",
  });
  assert.match(room, /data-run="child"[^>]*data-speaking="true"/);
  assert.doesNotMatch(room, /data-run="root"[^>]*data-speaking/);
  assert.equal(room.split("我已核对当日估值。").length, 2);
});

test("a later participant can take the floor in a large group, with every name accessible", () => {
  const seats = Array.from({ length: 12 }, (_, i) => ({
    run: `run${i}`,
    label: `研究员（${i}）`,
    status: "completed" as const,
  }));
  const room = render({ ...empty, seats, speakerRun: "run11", bubble: "本轮汇报。" });
  assert.match(room, /data-run="run11"[^>]*data-speaking="true"/);
  for (const { label } of seats) assert.ok(room.includes(label));
});

import { expect, test } from "bun:test";
import { follow, movePlayback, playbackIndex } from "../src/studio-playback";
import { taskHref, taskView } from "../src/task-data";

const entries = [{ seq: 2 }, { seq: 6 }, { seq: 13 }];

test("a research room link reopens the right task and other existing task links still resolve", () => {
  const route = new URLSearchParams(taskHref("offline task", "studio").slice(1));
  expect(route.get("task")).toBe("offline task");
  expect(taskView(route.get("view"))).toBe("studio");
  expect(taskView("flow")).toBe("flow");
  expect(taskView("unknown")).toBe("overview");
});

test("following tracks the latest event, while manual review stays at its original public event", () => {
  expect(playbackIndex(entries, follow)).toBe(2);
  const paused = movePlayback(entries, follow, { type: "seek", index: 1 });
  expect(paused).toEqual({ mode: "paused", seq: 6 });
  expect(playbackIndex([...entries, { seq: 18 }], paused)).toBe(1);
  expect(movePlayback(entries, paused, { type: "follow" })).toEqual(follow);
});

test("replay starts at the first record from the end, pauses, and resumes through the last real record", () => {
  const start = movePlayback(entries, follow, { type: "toggle" });
  expect(start).toEqual({ mode: "playing", seq: 2 });
  const second = movePlayback(entries, start, { type: "tick" });
  expect(second).toEqual({ mode: "playing", seq: 6 });
  const paused = movePlayback(entries, second, { type: "toggle" });
  expect(movePlayback(entries, paused, { type: "tick" })).toEqual(paused);
  expect(movePlayback(entries, paused, { type: "toggle" })).toEqual(second);
  expect(movePlayback(entries, second, { type: "tick" })).toEqual(follow);
  expect(movePlayback([], follow, { type: "toggle" })).toEqual(follow);
});

test("a short recording can replay, with out-of-range positions clamped to the records that exist", () => {
  const two = entries.slice(0, 2);
  expect(movePlayback(two, follow, { type: "toggle" })).toEqual({ mode: "playing", seq: 2 });
  expect(movePlayback(two, follow, { type: "seek", index: -4 })).toEqual({ mode: "paused", seq: 2 });
  expect(movePlayback(two, follow, { type: "seek", index: 7 })).toEqual({ mode: "paused", seq: 6 });
  expect(playbackIndex(two, { mode: "paused", seq: 99 })).toBe(1);
  expect(playbackIndex(two, { mode: "paused", seq: 2 })).toBe(0);
});

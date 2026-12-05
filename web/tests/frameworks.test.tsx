import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type ChanlunSnapshot,
  type ChanlunState,
  SnapshotFacts,
  viewerLink,
} from "../src/frameworks/chanlun/ChanlunView";
import { FrameworkFacts } from "../src/frameworks/FrameworksPage";
import { FrameworkView } from "../src/frameworks/FrameworkView";
import { frameworkHref } from "../src/frameworks/framework-route";
import { workspacePage } from "../src/task-data";

const framework = {
  id: "sample",
  name: "样例",
  description: "",
  viewId: "unregistered",
  samplingPeriods: ["1d"],
  operations: ["getSnapshot"],
  skills: [],
  tools: [],
};

test("framework catalog navigation preserves the selected stock and observation independently of research tasks", () => {
  expect(workspacePage("frameworks", true)).toBe("frameworks");
  expect(workspacePage("frameworks", false)).toBe("frameworks");
  const selection = { framework: "chanlun", symbol: "600000.SH", state: "f".repeat(64), asOf: "2026-01-05" };
  const hash = frameworkHref(selection);
  expect(Object.fromEntries(new URLSearchParams(hash.slice(1)))).toEqual({
    view: "frameworks",
    ...selection,
  });
});

test("only declared capabilities are displayed and unregistered views retain the catalog", () => {
  const html = renderToStaticMarkup(<FrameworkFacts framework={framework} />);
  expect(html).toContain("观察日快照");
  expect(html).not.toContain("历史回放");
  expect(renderToStaticMarkup(<FrameworkView framework={framework} symbol="" state="" asOf="" />)).toContain(
    "尚未注册",
  );
});

test("a state opens the server's pinned chart and distinguishes a zero from unavailable morphology", () => {
  const runId = "a".repeat(64);
  const item: ChanlunState = {
    stateId: "b".repeat(64),
    runId,
    symbol: "600000.SH",
    variant: "B",
    t0: "2010-01-01",
    asOf: "2026-12-02",
    ruleVersion: "r1",
    dataVersion: "d1",
    operations: ["getSnapshot"],
    firstObservation: null,
    lastObservation: null,
  };
  const base = `/api/market-monitor/stocks/600000.SH/experiments/${runId}/viewer/`;
  const snapshot: ChanlunSnapshot = {
    asOf: "2026-12-02",
    viewerUrl: `${base}?variant=B`,
    summary: { counts: { bars: 3, centers: 0 } },
  };
  expect(viewerLink(item, snapshot)).toBe(`${base}?variant=B`);
  expect(viewerLink(item, { ...snapshot, viewerUrl: "https://example.org/chart" })).toBe(null);
  const html = renderToStaticMarkup(<SnapshotFacts snapshot={snapshot} />);
  expect(html).toContain("线段级中枢</dt><dd>0");
  expect(html).toContain("笔级中枢</dt><dd>—");
});

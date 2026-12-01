import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChanObject, type ChanSnapshot } from "../src/ChanlunEvidence";
import { chanLayer, chanOverlay } from "../src/chanlun-layers";

test("a candidate segment keeps the engine's endpoint, dashed style and source rule", () => {
  const points = [
    { date: "2026-10-12", price: 18 },
    { date: "2026-10-22", price: 23 },
  ];
  const item = chanLayer.parse({
    id: "seg:1",
    group: "segments",
    kind: "line",
    label: "上行线段",
    level: 0,
    status: "candidate",
    points,
    endpointAt: "2026-10-22",
    availableAt: "2026-10-23",
    confirmedAt: null,
    revisionAvailableAt: "2026-10-26",
    revision: 2,
    ruleIds: ["A04"],
    parentIds: ["bi:2"],
    evidenceIds: ["e1/2026-10-22"],
    invalidation: null,
    basis: { boundary_case: "2" },
  });
  const drawing = chanOverlay(item);
  expect(drawing.points?.[1]).toEqual({ timestamp: Date.parse("2026-10-22T00:00:00+08:00"), value: 23 });
  expect(drawing.styles?.line?.style).toBe("dashed");
  const data = {
    rule_references: { A04: { title: "特征序列", source: "04 A04", lessons: "67、71、78" } },
  } as ChanSnapshot;
  const html = renderToStaticMarkup(<ChanObject item={item} data={data} />);
  for (const text of ["候选", "待确认", "2026-10-26", "e1/2026-10-22", "bi:2", "特征序列", "67、71、78"])
    expect(html).toContain(text);
});

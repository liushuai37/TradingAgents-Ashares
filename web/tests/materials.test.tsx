import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import FrameworksPage from "../src/frameworks/FrameworksPage";
import { RunMaterialArchive, RunMaterialList } from "../src/frameworks/materials/RunMaterialArchive";
import { VersionRuns } from "../src/frameworks/materials/MaterialUsage";
import { materialPath, materialsHref, type RunMaterials } from "../src/frameworks/materials/materials-data";

const scope = { sid: "session-a", rid: "run-b" };
const recorded: RunMaterials = {
  sessionId: scope.sid,
  runId: scope.rid,
  coverage: "captured",
  materials: [
    {
      id: "skill.chan-theory",
      owner: "chan-theory",
      kind: "skill",
      label: "缠论方法",
      version: "a".repeat(64),
      updatedAt: "2026-12-05T02:03:04Z",
      content: "当轮正文\n<script>plain()</script>",
    },
  ],
};

test("run archive renders the bound version as text and distinguishes old and empty runs", () => {
  const html = renderToStaticMarkup(<RunMaterialList {...scope} value={recorded} />);
  expect(html).toContain("缠论方法");
  expect(html).toContain("a".repeat(64));
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
  for (const [coverage, reading] of [
    ["unrecorded", "未记录资料原文"],
    ["captured", "没有装配文字资料"],
  ] as const) {
    expect(
      renderToStaticMarkup(<RunMaterialList {...scope} value={{ ...recorded, coverage, materials: [] }} />),
    ).toContain(reading);
  }
  expect(
    renderToStaticMarkup(<RunMaterialList sid="elsewhere" rid={scope.rid} value={recorded} />),
  ).not.toContain("当轮正文");
  expect(renderToStaticMarkup(<RunMaterialArchive {...scope} />)).not.toContain("当轮正文");
});

test("catalog, material editor and proposed edits have stable separate routes", () => {
  expect(materialPath("skill.x/y", "a".repeat(64))).toBe(
    "/api/research/materials/skill.x%2Fy?version=" + "a".repeat(64),
  );
  const hash = materialsHref("reference.price-evidence-review.coverage");
  expect(new URLSearchParams(hash.slice(1)).get("material")).toBe("reference.price-evidence-review.coverage");
  const editor = renderToStaticMarkup(<FrameworksPage hash={hash} />);
  expect(editor).toContain("资料目录");
  expect(editor).not.toContain("正在读取框架目录");
  expect(renderToStaticMarkup(<FrameworksPage hash="#view=frameworks&section=proposals" />)).toContain(
    "正在读取修改提案",
  );
});

test("usage links open only runs matching the exact selected material version", () => {
  const item = recorded.materials[0];
  const page = {
    id: item.id,
    version: item.version,
    nextOffset: null,
    until: "2026-12-05T03:04:05Z",
    runs: [
      {
        sessionId: "sa",
        runId: "ra",
        symbol: "601398.SH",
        mode: "offline",
        date: "2026-12-02",
        status: "succeeded" as const,
        createdAt: "2026-12-04T09:00:00Z",
      },
    ],
  };
  const valid = renderToStaticMarkup(<VersionRuns id={item.id} version={item.version} page={page} />);
  expect(valid).toContain("601398.SH");
  expect(valid).toContain("session=sa&amp;run=ra");
  expect(valid).toContain("task=ra&amp;view=report");
  expect(
    renderToStaticMarkup(<VersionRuns id={item.id} version={"b".repeat(64)} page={page} />),
  ).not.toContain("601398.SH");
});

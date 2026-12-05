import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { IcbcExperiment } from "../src/IcbcExperiment";

test("ICBC report preserves all five published baselines in their displayed columns", () => {
  const html = renderToStaticMarkup(<IcbcExperiment />);
  const headings = [...html.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map((cell) => cell[1]);
  expect(headings).toEqual(["组别", "计算首日", "日线根数", "已确认笔", "形成中笔", "待裁决段"]);
  const tableBody = html.match(/<tbody>(.*?)<\/tbody>/s)?.[1] ?? "";
  const rows = [...tableBody.matchAll(/<tr>(.*?)<\/tr>/gs)].map((row) =>
    [...row[1].matchAll(/<t[dh][^>]*>([^<]+)<\/t[dh]>/g)].map((cell) => cell[1]),
  );
  // docs/icbc-experiment.md, “五个 T0 的期末观察”, commit 91226c4.
  expect(rows).toEqual([
    ["A · 上市日", "2006-10-27", "4,863", "217", "2", "4"],
    ["B", "2010-01-04", "4,094", "173", "2", "4"],
    ["C", "2015-01-05", "2,895", "130", "2", "3"],
    ["D", "2020-01-02", "1,676", "76", "2", "1"],
    ["E", "2025-01-02", "464", "17", "2", "1"],
  ]);
});

test("ICBC report states its adjustment, period, confirmation limits and pinned sources", () => {
  const html = renderToStaticMarkup(<IcbcExperiment />);
  expect(html).toContain("601398.SH · 2006-10-27 至 2026-12-02 · 固定后复权日线");
  expect(html).toContain("五组起点均未形成由已确认线段构造的 L1 中枢");
  expect(html).toContain("笔级中枢与候选走势");
  expect(html).toContain("<code>chan-l0-strict/1</code>");
  const source =
    "https://github.com/liushuai37/TradingAgents-Ashares/blob/91226c4e5a103a93847a4c5e6d369cad17f0a8ba/docs/";
  for (const file of ["icbc-experiment.md", "market-research-data.md"]) {
    expect(html).toContain(`href="${source}${file}"`);
  }
});

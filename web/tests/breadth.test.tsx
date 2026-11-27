import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { queryBreadth } from "../../src/data/ashares/breadth";
import { BreadthView } from "../src/BreadthView";

test("breadth evidence has equivalent numeric readings for its plot and discloses missing open days", async () => {
  const r = await queryBreadth({ mode: "offline", from: "2026-11-16", asOf: "2026-11-20" });
  const html = renderToStaticMarkup(<BreadthView result={r} />);
  expect(html).toContain("80.00%");
  expect(html).toContain("涨跌家数走势");
  expect(html).toContain("离线合成样本");
  expect(html).toContain('scope="row">2026-11-20');
  expect(html).toContain("成交额（亿元）");
  const gap = renderToStaticMarkup(
    <BreadthView result={{ ...r, points: [{ date: r.query.asOf, stats: null }] }} />,
  );
  expect(gap).toContain("开市日行情缺失");
  expect(gap).not.toContain("0.00%");
});

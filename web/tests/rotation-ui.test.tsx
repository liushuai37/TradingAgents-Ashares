import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { queryRotation } from "../../src/data/ashares/rotation";
import { RotationView } from "../src/RotationView";

test("rotation provides a labelled date picker, accessible table and mature-only followup values", async () => {
  const r = await queryRotation({ mode: "offline", from: "2026-11-09", asOf: "2026-11-20" });
  const html = renderToStaticMarkup(<RotationView result={r} />);
  expect(html).toContain("行业涨跌热力图");
  expect(html).toContain("离线合成样本");
  expect(html).toContain("<caption");
  expect(html).toContain("行业成交占比");
  expect(html).toContain("入榜连续天数");
  expect(html).toContain("后续5日");
  expect(html).toContain("2026-11-09");
  expect(html).toContain('scope="row"');
});

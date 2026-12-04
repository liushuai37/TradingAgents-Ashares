import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { DatasetResult } from "../../src/data/ashares/datasets";
import { DatasetBreakdown } from "../src/DatasetBreakdown";

const base: DatasetResult = {
  dataset: "income",
  label: "利润表",
  description: "",
  source: "Tushare",
  from: "2025-09-30",
  asOf: "2026-09-30",
  fields: [
    "ann_date",
    "f_ann_date",
    "end_date",
    "report_type",
    "total_revenue",
    "n_income_attr_p",
    "basic_eps",
  ],
  rows: [
    ["20260801", "20260815", "20260630", "1", 0, null, 1.24],
    ["20260410", "20260410", "20260331", "1", 12, 3, 0.6],
  ],
  matched: 2,
  truncated: false,
};

test("financial disclosures retain report and actual release dates, zero amounts and missing values", () => {
  const html = renderToStaticMarkup(<DatasetBreakdown result={base} />);
  for (const value of ["2026-06-30", "2026-08-15", "2026-03-31", "1.24", "缺失", "营业总收入", "0"])
    expect(html).toContain(value);
});

test("constituent comparison uses only the selected snapshot and ranks the returned rows", () => {
  const html = renderToStaticMarkup(
    <DatasetBreakdown
      result={{
        ...base,
        dataset: "index_weight",
        fields: ["con_code", "weight", "trade_date"],
        rows: [
          ["LAST", 3, "20260930"],
          ["FIRST", 4, "20260930"],
          ["PRIOR", 20, "20260831"],
          ["NO_WEIGHT", null, "20260930"],
        ],
        truncated: true,
      }}
    />,
  );
  expect(html).toContain("2026-08-31");
  expect(html).toContain("4%");
  expect(html.indexOf("FIRST")).toBeLessThan(html.indexOf("LAST"));
  expect(html).not.toContain("PRIOR");
  expect(html).not.toContain("NO_WEIGHT");
});

test("broker research reading view groups forecast periods of the same dated publication", () => {
  const html = renderToStaticMarkup(
    <DatasetBreakdown
      result={{
        ...base,
        dataset: "report_rc",
        fields: ["report_title", "org_name", "report_date", "quarter", "rating"],
        rows: [
          ["中报点评", "机构甲", "20260815", "2026Q4", "增持"],
          ["中报点评", "机构甲", "20260815", "2027Q4", "增持"],
        ],
      }}
    />,
  );
  expect(html.match(/中报点评/g)).toHaveLength(1);
  for (const value of ["机构甲", "2026-08-15", "2026Q4", "2027Q4"]) expect(html).toContain(value);
  expect(renderToStaticMarkup(<DatasetBreakdown result={{ ...base, rows: [] }} />)).toBe("");
});

test("trading calendar distinguishes reported closure, a missing day, and dates outside the query", () => {
  const html = renderToStaticMarkup(
    <DatasetBreakdown
      result={{
        ...base,
        dataset: "trade_cal",
        fields: ["cal_date", "is_open", "exchange"],
        from: "2026-09-27",
        asOf: "2026-09-30",
        rows: [
          ["20260930", 1, "SZSE"],
          ["20260927", "0", "SZSE"],
        ],
        truncated: true,
      }}
    />,
  );
  for (const state of ["2026-09-30 开市", "2026-09-27 休市", "2026-09-28 未返回", "2026-09-26 区间外"])
    expect(html).toContain(state);
});

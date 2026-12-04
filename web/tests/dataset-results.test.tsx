import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TUSHARE_DATASETS } from "../../src/data/ashares/catalog";
import type { DatasetResult } from "../../src/data/ashares/datasets";
import { DatasetResults } from "../src/DatasetResults";
import { datasetCandles, fieldLabel, trendPoints } from "../src/dataset-display";

const daily: DatasetResult = {
  dataset: "daily",
  label: "个股未复权日线",
  description: "未复权",
  source: "Tushare",
  symbol: "000001.SZ",
  from: "2026-09-21",
  asOf: "2026-09-30",
  matched: 8,
  truncated: true,
  fields: ["ts_code", "trade_date", "low", "high", "open", "close", "vol", "amount"],
  rows: [
    ["000001.SZ", "20260930", 11.33, 11.65, 11.36, 11.57, 1045357.45, null],
    ["000001.SZ", "20260929", 11.2, 11.4, 11.3, 11.35, 0, 121.6789231],
  ],
};

test("query results name each native field and preserve its returned row, units and precision", () => {
  for (const [dataset, meta] of Object.entries(TUSHARE_DATASETS))
    for (const field of meta.fields) expect(fieldLabel(dataset, field)).toMatch(/[\p{Script=Han}]/u);
  const html = renderToStaticMarkup(<DatasetResults result={daily} />);
  for (const word of [
    "Tushare",
    "000001.SZ",
    "2026-09-21",
    "2026-09-30",
    "返回 2 行",
    "匹配 8 行",
    "部分结果",
    "金额",
    "千元",
    "1045357.45",
    "121.6789231",
    "缺失",
    'scope="col"',
    'scope="row"',
    "<caption",
    "trade_date",
  ])
    expect(html).toContain(word);
  expect(html).not.toContain("证据编号");
});

test("native OHLCV stays in dataset units and ascending time, and incomplete candles stay out of the chart", () => {
  const candles = datasetCandles(daily);
  expect(candles.map((row) => [row.open, row.high, row.low, row.close, row.volume])).toEqual([
    [11.3, 11.4, 11.2, 11.35, 0],
    [11.36, 11.65, 11.33, 11.57, 1045357.45],
  ]);
  expect(candles[0].timestamp).toBeLessThan(candles[1].timestamp);
  expect(
    datasetCandles({
      ...daily,
      rows: [
        ["000001.SZ", "20260930", null, 12, 11, 11, 2, 2],
        ["000001.SZ", "20260929", 10, 12, 11, 11, null, 2],
      ],
    }),
  ).toMatchObject([{ close: 11 }]);
  expect(fieldLabel("daily", "vol")).toContain("手");
  expect(fieldLabel("sw_daily", "vol")).toContain("万股");
  expect(fieldLabel("repurchase", "vol")).toContain("股");
  expect(fieldLabel("index_daily", "close")).toContain("点");
});

test("signed metric observations preserve date order, real zeros and null gaps", () => {
  expect(
    trendPoints(
      {
        ...daily,
        fields: ["net_mf_amount", "trade_date"],
        rows: [
          [0, "20260930"],
          [null, "20260929"],
          [-18.2, "20260928"],
        ],
      },
      "net_mf_amount",
    ),
  ).toEqual({
    dates: ["2026-09-28", "2026-09-29", "2026-09-30"],
    values: [-18.2, null, 0],
  });
});

test("a successful empty announcement query says what was observed without inferring permissions", () => {
  const html = renderToStaticMarkup(
    <DatasetResults
      result={{
        ...daily,
        dataset: "anns_d",
        label: "上市公司公告",
        description: "公告需单独授权。",
        rows: [],
        matched: 0,
        truncated: false,
      }}
    />,
  );
  expect(html).toContain("未返回记录");
  expect(html).toContain("单独授权");
  expect(html).not.toContain("权限不足");
  expect(html).not.toContain('role="img"');
});

test("the metric view names the unit and offers another field even when the selected one is all missing", () => {
  const valuation = {
    ...daily,
    dataset: "daily_basic",
    fields: ["trade_date", "pe_ttm", "pb"],
    rows: [["20260930", null, 0.4795]],
  };
  const html = renderToStaticMarkup(<DatasetResults result={valuation} />);
  expect(html).toContain("本次结果没有可绘制的滚动市盈率（倍）");
  expect(html).toContain('<option value="pb">市净率（倍）');
  expect(html).toContain("0.4795");
  const fund = renderToStaticMarkup(
    <DatasetResults
      result={{
        ...valuation,
        dataset: "moneyflow",
        fields: ["trade_date", "net_mf_amount"],
        rows: [["20260930", 0]],
      }}
    />,
  );
  expect(fund).toContain("净流入额（万元）走势");
  const basic = renderToStaticMarkup(
    <DatasetResults
      result={{
        ...valuation,
        dataset: "stock_basic",
        fields: ["symbol", "list_date"],
        rows: [["000001", "19910403"]],
      }}
    />,
  );
  expect(basic).toContain("上市日期");
  expect(basic).not.toContain('role="img"');
});

import { expect, test } from "bun:test";
import { renderToStaticMarkup as render } from "react-dom/server";
import { SectorFacts, matchingSector, type SectorSnapshot } from "../src/frameworks/SectorObservation";
import { TriggerConditions } from "../src/frameworks/AutomaticResearch";
import { RetainedEvidence } from "../src/frameworks/RunFrameworkEvidence";
import { ArchiveProgress } from "../src/frameworks/StockArchiveSync";
import { frameworkHref } from "../src/frameworks/framework-route";

const identity = {
  stateId: "state",
  symbol: "601398.SH",
  ruleVersion: "rotation/v1",
  dataVersion: "version",
  asOf: "2026-12-02",
};
const stock = {
  ...identity,
  frameworkId: "sector-rotation",
  instanceId: "i",
  enabled: true,
  samplingPeriod: "1d" as const,
  t0: "2026-12-01",
};
const sectors = Array.from({ length: 6 }, (_, i) => ({
  code: String(801780 + i) + ".SI",
  name: i ? "行业" + i : "银行",
}));
const first = {
  date: "2026-12-01",
  pct: [0, 0, 0, 0, 0, 0],
  close: [100, 100, 100, 100, 100, 100],
  amount: [0, 0, 0, 0, 0, 0],
  top: [0, 1, 2, 3, 4],
  rankedCount: 6,
  rank: 1,
  industryCodes: [sectors[0]!.code],
  industryCode: sectors[0]!.code,
  industryName: "银行",
  industryPct: 0,
  industryClose: 100,
  benchmarkClose: 200,
  benchmarkPct: 0,
  relativePp: 0,
  coverage: "complete" as const,
  inTopFive: true,
};
const second = {
  ...first,
  date: identity.asOf,
  close: [96, 100, 100, 100, 100, 100],
  pct: [-4, 0, 0, 0, 0, 0],
  benchmarkClose: 202,
  benchmarkPct: 1,
  industryClose: 96,
  industryPct: -4,
  relativePp: -5,
  rank: 6,
  top: [1, 2, 3, 4, 5],
  inTopFive: false,
};
const archive: SectorSnapshot = {
  ...stock,
  source: "测试",
  availableAt: "2026-12-03T09:00:00+08:00",
  sourceRetrievedAt: "2026-12-02T19:00:00+08:00",
  snapshot: { sectors, rows: [first, second], sourceRef: {}, benchmark: "000300.SH" },
};
test("sector view explains daily relative return, index base and verified rank and offers fallback values", () => {
  const html = render(<SectorFacts value={archive} />);
  for (const item of [
    "银行",
    "801780.SI",
    "行业相对沪深300",
    "百分点",
    "-5",
    "-4%",
    "6 / 6",
    "共同基日 2026-12-01",
    "曲线数值与收盘点位",
    "每日涨跌幅",
    "2026-12-02 申万一级行业行情",
  ])
    expect(html).toContain(item);
  const missing = {
    ...second,
    coverage: "membership_ambiguous" as const,
    industryCode: null,
    industryName: null,
    industryCodes: [sectors[0]!.code, sectors[1]!.code],
    rank: null,
    relativePp: null,
    industryPct: null,
  };
  const partial = render(
    <SectorFacts value={{ ...archive, snapshot: { ...archive.snapshot, rows: [first, missing] } }} />,
  );
  expect(partial).toContain("当日行业归属不唯一");
  expect(partial).toContain("候选行业");
  expect(partial).not.toContain("共同基日");
  expect(partial).toContain("选择行业");
});
test("frozen sector evidence checks the observation identity, ordered prefix and dimensions of the heatmap", () => {
  expect(matchingSector(archive, identity)).toBe(true);
  for (const override of [
    { symbol: "000001.SZ" },
    { stateId: "other" },
    { asOf: first.date },
    { dataVersion: "later" },
    { ruleVersion: "new" },
  ])
    expect(matchingSector(archive, { ...identity, ...override })).toBe(false);
  for (const rows of [
    [second, first],
    [{ ...first, date: "2026-12-03" }, second],
    [{ ...first, pct: [0] }, second],
    [{ ...first, top: [9] }, second],
  ])
    expect(matchingSector({ ...archive, snapshot: { ...archive.snapshot, rows } }, identity)).toBe(false);
  const html = render(
    <RetainedEvidence
      data={{ frameworks: [stock], coverage: "captured", evidenceAsOf: identity.asOf }}
      path="/sessions/test/runs/original"
      cutoff={identity.asOf}
      symbol={identity.symbol}
    />,
  );
  expect(html).toContain("查看本轮留存的行业轮动与相对收益");
  expect(html).not.toContain("同步行业行情");
});
test("sector rules expose only rotation transitions and the framework route retains the stock", () => {
  const html = render(<TriggerConditions ids={["i"]} instances={[stock]} onChange={() => {}} />);
  for (const label of ["行业轮动事件", "所属行业进入前五", "所属行业离开前五", "轮动信号修订"])
    expect(html).toContain(label);
  expect(html).not.toContain("龙虎榜上榜披露");
  expect(
    frameworkHref({ framework: "sector-rotation", symbol: identity.symbol, asOf: identity.asOf }),
  ).toContain("symbol=601398.SH");
  expect(
    render(
      <ArchiveProgress
        receipt={{
          symbol: stock.symbol,
          asOf: identity.asOf,
          state: "partial",
          totalDays: 4,
          completedDays: 3,
        }}
        kind="rotation"
      />,
    ),
  ).toContain("行业数据覆盖不全");
});

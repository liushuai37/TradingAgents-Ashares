import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TurtleFacts, type TurtleSnapshot } from "../src/frameworks/TurtleView";
import { RetainedEvidence } from "../src/frameworks/RunFrameworkEvidence";
import { DailyArchiveStart } from "../src/frameworks/DailyArchiveStart";
import { TriggerConditions } from "../src/frameworks/AutomaticResearch";
import {
  canTrigger,
  instanceTitle,
  type FrameworkInstance,
  DailySyncStatus,
} from "../src/frameworks/StockFrameworkInstances";

const day = "2026-12-02";
test("initialization requires an explicit stock-specific research start day", () => {
  const html = renderToStaticMarkup(<DailyArchiveStart symbol="601398.SH" onReady={() => {}} />);
  expect(html).toContain("研究起算日期（T0）");
  expect(html).toContain('type="date"');
  expect(html).toContain('button type="submit" disabled');
});
test("stock configuration reports ready, failed and not-yet-synchronized start dates independently", () => {
  const base = {
    tradeDate: day,
    dataVersion: "abcdef0011223344",
    checkedAt: "2026-12-02T09:00:00Z",
    error: null,
  };
  const html = renderToStaticMarkup(
    <DailySyncStatus
      starts={["2006-10-27", "2015-01-05", "2020-04-01"]}
      items={[
        { ...base, t0: "2006-10-27", status: "ready", missingSessions: 2, conflicts: 1 },
        { ...base, t0: "2015-01-05", status: "failed", error: "版本未到齐" },
      ]}
    />,
  );
  for (const label of [
    "已就绪",
    "行情缺口 2 个开市日",
    "行情冲突 1 个开市日",
    "版本未到齐",
    "同步失败",
    "待首次同步",
    day,
    "abcdef001122",
  ])
    expect(html).toContain(label);
});
const event = {
  id: "t1",
  kind: "turtleAdd",
  reason: "half_atr_add",
  unitsBefore: 1,
  unitsAfter: 3,
  price: 23.4,
};
const summary: TurtleSnapshot["summary"] = {
  status: "observed",
  rawClose: 8.1,
  adjustedClose: 23.4,
  units: 3,
  atr: 0.77,
  entryHigh: 22,
  exitLow: 19.2,
  entryPrice: 21,
  lastUnitPrice: 23.4,
  nextAddPrice: 23.8,
  stopPrice: 22.0,
  events: [event],
  priceBasis: "back_adjusted",
};
const record: TurtleSnapshot = {
  frameworkId: "turtle",
  symbol: "601398.SH",
  asOf: day,
  stateId: "st",
  ruleVersion: "rule",
  dataVersion: "data",
  variant: "20-10",
  parameters: { atrPeriod: 20, addStepN: 0.5, stopN: 2, maxUnits: 4 },
  summary,
  snapshot: { rows: [{ ...summary, date: day }] },
};
const instance: FrameworkInstance = {
  frameworkId: "turtle",
  instanceId: "ins",
  symbol: record.symbol,
  samplingPeriod: "1d",
  t0: "2006-10-27",
  variant: "20-10",
  enabled: true,
  operations: ["getSnapshot", "replay", "getEvents"],
};
test("turtle channels, basis and aggregated add units are visible as simulated observations", () => {
  const html = renderToStaticMarkup(<TurtleFacts record={record} />);
  for (const msg of [
    "截至 " + day,
    "20日",
    "10日",
    "未复权收盘",
    "后复权收盘",
    "保护性止损价",
    "ATR（20日）",
    "1 → 3 单位",
    "23.4",
    "当前模拟持仓 3 单位",
  ])
    expect(html).toContain(msg);
  const warm = {
    ...summary,
    status: "warmup" as const,
    events: [],
    units: null,
    entryHigh: null,
    exitLow: null,
  };
  const empty = renderToStaticMarkup(
    <TurtleFacts record={{ ...record, summary: warm, snapshot: { rows: [] } }} />,
  );
  expect(empty).toContain("指标预热");
  expect(empty).toContain("未确定");
  expect(empty).not.toContain("当前模拟持仓 0");
});
test("turtle evidence stays in its original session, and event controls omit chanlun layers", () => {
  expect(canTrigger(instance)).toBe(true);
  expect(instanceTitle(instance)).toContain("20-10 日通道");
  const h = renderToStaticMarkup(
    <TriggerConditions ids={["ins"]} instances={[instance]} onChange={() => {}} />,
  );
  expect(h).toContain("通道突破");
  expect(h).toContain("加仓");
  expect(h).toContain("退出");
  expect(h).not.toContain("笔级走势");
  const archive = renderToStaticMarkup(
    <RetainedEvidence
      data={{
        coverage: "captured",
        evidenceAsOf: day,
        frameworks: [
          { ...record, instanceId: "ins", t0: "2006-10-27", summary: undefined, samplingPeriod: "1d" },
        ],
      }}
      path="/archive"
      symbol={record.symbol}
      cutoff={day}
    />,
  );
  expect(archive).toContain("本轮留存的海龟通道与事件");
  expect(archive).not.toContain("查看本轮留存的日线行情证据");
});

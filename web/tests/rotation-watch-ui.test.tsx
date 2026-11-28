import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MarketPage } from "../src/MarketPage";
import { type WatchReport, WatchResults } from "../src/RotationWatch";

const industry = {
  code: "fixture",
  name: "首次到期行业",
  status: "due",
  samples: 11,
  meanCycle: 6.3,
  medianCycle: 6,
  meanOn: 2,
  meanOff: 4.3,
  lastEntry: "2026-11-18",
  lastExit: "2026-11-20",
  elapsedNext: 7,
  offSessions: 5,
  threshold: 7,
  remainingSessions: 0,
} as const;
const report: WatchReport = {
  asOf: "2026-11-26",
  nextSession: "2026-11-27",
  windowStart: "2025-11-27",
  topN: 5,
  minSamples: 3,
  completeSessions: 241,
  totalSessions: 242,
  industries: [
    industry,
    {
      ...industry,
      code: "over",
      name: "已经超期行业",
      status: "overdue",
      elapsedNext: 10,
      remainingSessions: -3,
    },
    { ...industry, code: "small", name: "样本少的行业", status: "insufficient", samples: 1, threshold: null },
  ],
  previousReview: {
    session: "2026-11-26",
    entries: [
      { code: "a", name: "回顾甲", trigger: "due", returned: true },
      { code: "b", name: "回顾乙", trigger: "due", returned: false },
      { code: "c", name: "回顾丙", trigger: "overdue", returned: true },
    ],
  },
};

test("the watch is available before a rotation query and absent from breadth", () => {
  const market = (kind: "rotation" | "breadth") =>
    renderToStaticMarkup(<MarketPage kind={kind} hash={`#view=${kind}`} onResearch={() => {}} />);
  expect(market("rotation")).toContain("下个交易日回榜提醒");
  expect(market("breadth")).not.toContain("下个交易日回榜提醒");
});

test("shows newly due first, older reminders separately, evidence and actual prior outcomes", () => {
  const html = renderToStaticMarkup(<WatchResults report={report} historical={false} />);
  expect(html).toContain("2026-11-27");
  expect(html.indexOf("首次到期行业")).toBeLessThan(html.indexOf("已经超期行业"));
  for (const item of [
    "平均回榜间隔",
    "提醒阈值 7 天",
    "历史平均榜外 4.3 天",
    "截至收盘已离榜 5 天",
    "超当前阈值 3 天",
    "此前已到期",
    "同一轮持续榜外只提示一次",
    "6.3",
    "2026-11-18",
    "2026-11-20",
    "样本少的行业",
    "241 / 242",
    "首次到期 2 个，实际回榜 1 个",
    "回顾乙",
    "未回榜",
    'scope="row"',
    'scope="col"',
  ])
    expect(html).toContain(item);
});

test("labels archive and distinguishes no trigger from missing data", () => {
  const html = renderToStaticMarkup(
    <WatchResults report={{ ...report, industries: [], previousReview: null }} historical />,
  );
  expect(html).toContain("历史快照");
  expect(html).toContain("可用数据不足");
  expect(html).not.toContain("目标交易日没有首次到期的行业");
  expect(html).not.toContain("盘后核对");
});

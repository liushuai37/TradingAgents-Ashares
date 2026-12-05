import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MarketPanels, seriesPath } from "../src/cockpit/MarketPanels";
import { PortfolioPanels } from "../src/cockpit/PortfolioPanels";
import {
  type CockpitPortfolio,
  type CockpitStock,
  type Venue,
  initialScope,
  livePaths,
} from "../src/cockpit/cockpit-data";

test("market and account share an explicit Shanghai historical visibility cutoff", () => {
  const date = "2026-12-02";
  const urls = livePaths("offline", date, "2026-12-05");
  for (const path of [urls.market, urls.portfolio]) {
    const url = new URL(path, "http://localhost");
    expect(url.searchParams.get("knownAt")).toBe(date + "T23:59:59.999999+08:00");
  }
  expect(urls.market).not.toContain("mode=");
  expect(urls.portfolio).toContain("mode=offline");
  expect(livePaths("tushare", date, date).knownAt).toBeUndefined();
  expect(initialScope("#view=monitor&mode=offline&asOf=2027-02-31&snapshot=s", date)).toEqual({
    mode: "offline",
    asOf: date,
    snapshot: "s",
  });
});

test("a missing minute breaks a chart line and lunch joins the scheduled trading slots", () => {
  const points = ["09:31", "09:32", "09:34", "11:30", "13:01", "13:02"].map((time, i) => ({
    time,
    value: i,
  }));
  expect(seriesPath(points, "value", 0, 5).match(/M/g)).toHaveLength(3);
  expect(seriesPath(points, "previous", 0, 5).trim()).toBe("");
});

const sampleVenue: Venue = {
    venue: "ALL",
    listed: 10,
    quoted: 8,
    up: 3,
    down: 3,
    flat: 1,
    unknownDirection: 1,
    suspended: 1,
    missing: 1,
    upLimit: null,
    downLimit: 0,
    coveragePct: 90,
    amountYuan: 123456789,
    volumeHands: 14200,
    previousDate: null,
    previousAmountYuan: null,
    previousVolumeHands: null,
    points: [],
};

test("market panels distinguish unpublished, zero, and incomplete breadth, with explicit turnover units", () => {
  const m = renderToStaticMarkup(
    <MarketPanels
      data={{
        tradeDate: "2026-12-02",
        knownAt: "2026-12-02",
        availableAt: null,
        dataVersion: "frozen",
        source: "共享行情",
        indices: [
          {
            symbol: "000001.SH",
            name: "上证指数",
            asOf: null,
            close: null,
            changePct: null,
            status: "unpublished",
            minuteStatus: "unpublished",
            points: [],
          },
        ],
        venues: [sampleVenue],
        basis: "daily",
        notes: [],
      }}
    />,
  );
  for (const value of [
    "上证指数",
    "暂无点位记录",
    "42.86%",
    "90%",
    "缺行情 / 方向未知",
    "— / 0",
    "当日成交量（万手）",
    "当日成交额（亿元）",
    "已报价样本",
    "收盘覆盖待核实",
    "收盘可比性待核实",
    "已报价 / 范围（只）",
    "1.23",
    "1.42",
    "此市场和交易日暂无分钟量能记录。",
  ])
    expect(m).toContain(value);
});

test("each venue labels verified closing totals, coverage and comparison using its own receipt", () => {
  const available = "2026-12-06T03:12:00+08:00";
  const common: Venue = { ...sampleVenue, basis: "daily", previousDate: "2026-12-01", previousQuoted: 8 };
  const data = {
    tradeDate: "2026-12-02", knownAt: "2026-12-06T04:00:00+08:00", availableAt: "2026-12-06T03:59:00+08:00",
    dataVersion: "frozen", source: "测试归档", basis: "daily", indices: [], notes: [],
  };
  const row = (venue: Venue) => renderToStaticMarkup(<MarketPanels data={{ ...data, venues: [venue] }} />)
    .split('aria-label="沪深北成交额及成交量"')[1]!.split("</tbody>")[0]!;
  const all = row({ ...common, quoted: 10, missing: 0, suspended: 0, coveragePct: 100, closeAvailableAt: available,
    closeCoverage: "complete", previousComparable: true, previousDateSource: "mixed" });
  expect(all).toContain("全市场收盘合计");
  expect(all).toContain("收盘覆盖完整");
  expect(all).toContain('dateTime="' + available + '"');
  expect(all).toContain("两日收盘可比");
  expect(all).toContain("部分市场取交易日历，其余按连续两日收盘成交核实");
  const partial = row({ ...common, venue: "BJ", closeCoverage: "partial", closeAvailableAt: null,
    previousComparable: false, comparisonReason: "缺少前一交易日收盘回执", previousDateSource: "consecutive_traded_dates" });
  expect(partial).toContain("已报价样本");
  expect(partial).toContain("收盘覆盖部分股票");
  expect(partial).toContain("未留存");
  expect(partial).toContain("两日收盘不可比");
  expect(partial).toContain("连续两个自然日均有收盘成交");
  expect(partial).toContain("缺少前一交易日收盘回执");
  expect(partial).not.toContain("03:59:00");
  const intraday = row({ ...common, venue: "SH", basis: "minute", closeCoverage: "unverified", previousDateSource: "mixed" });
  expect(intraday).toContain("盘中已报价样本");
  expect(intraday).toContain("同分钟样本");
  expect(intraday).not.toContain("两日收盘可比");
  expect(intraday).not.toContain("部分市场取交易日历");
});

const stock: CockpitStock = {
  symbol: "601398.SH",
  quantity: 60,
  cost: 301.2,
  averageCost: 5.02,
  value: null,
  unrealized: null,
  realized: 78.2,
  changePct: null,
  quote: null,
  weightPct: null,
  strategies: [{ strategy: "缠论", quantity: 60, cost: 301.2, sellableQuantity: 60 }],
  frameworks: [],
  monitorStatus: "overdue",
  required: true,
  sessionIds: [],
  signal: { kind: "S1", status: "candidate", at: "2026-12-02T15:00:00+08:00",
    sourceTool: "analyze_chan", engineVersion: "chanlun-library-v1", ruleVersion: "A06-test",
    evidence: "e13", recordedAt: "2026-12-02T16:00:00+08:00", runId: "source-run", reportAvailable: true },
  watchlisted: false,
};
const portfolio: CockpitPortfolio = {
  mode: "offline",
  asOf: "2026-12-02",
  knownAt: "2026-12-02T15:00:00+08:00",
  source: "本地账本",
  account: {
    cash: null,
    totalAssets: null,
    marketValue: null,
    positionPct: null,
    unrealized: null,
    realized: 78.2,
    pnl: null,
    currency: "CNY",
    openingKnown: false,
  },
  holdings: [stock, { ...stock, symbol: "600000.SH" }],
  watchlist: [],
  alerts: [{ symbol: "600000.SH", kind: "overdue", message: "行情监控逾期", at: null }],
  events: [
    {
      kind: "report",
      title: "历史报告",
      runId: "r",
      sessionId: "s",
      at: "2026-12-02T15:00:00+08:00",
      symbol: "601398.SH",
      status: "succeeded",
    },
  ],
};
test("each held strategy opens its recorded session at the frozen cutoff", () => {
  const [legacy] = stock.strategies;
  const positions = [
    { ...legacy!, strategy:"趋势", sessionId:"trend-session", sessionSource:"AUTO_SIGNAL", sessionLinkReason:"explicit", openingTradeId:"open-trend" },
    { ...legacy!, strategy:"价值", sessionId:"value-session", sessionSource:"TRADE_IMPORT", sessionLinkReason:"trade-import", openingTradeId:"open-value" },
    { ...legacy!, strategy:"送转承接", sessionId:"bonus-session", sessionSource:"TRADE_IMPORT", sessionLinkReason:"distribution", openingDistributionId:"bonus-event" },
    { ...legacy!, strategy:"旧仓位" },
    { ...legacy!, strategy:"平仓", quantity:0 },
  ];
  const html = renderToStaticMarkup(<PortfolioPanels data={{...portfolio, holdings:[{
    ...stock, strategies:positions, sessionIds:["unrelated-stock-session"],
    signal:{ ...stock.signal!, sessionId:"latest-signal-session" },
  }]}} editable={false} onChange={() => {}} />);
  for (const id of ["trend-session","value-session","bonus-session"]) {
    const url = Array.from(html.matchAll(/href="([^"]+)"/g), m => new URLSearchParams(m[1]!.slice(1).replaceAll("&amp;", "&")))
      .find(q => q.get("session") === id);
    expect(url?.get("asOf")).toBe(portfolio.asOf);
    expect(url?.get("knownAt")).toBe(portfolio.knownAt);
    expect(url?.get("symbol")).toBe(stock.symbol);
  }
  expect(html).toContain("自动研究信号 · 会话");
  expect(html).toContain("本持仓周期的送转股回执 bonus-event");
  expect(html).toContain("送转股到账时承接");
  expect(html).toContain("成交补录 · 会话");
  expect(html).toContain("未留存归属");
  expect(html).toContain("已平仓");
  expect(html).not.toContain("session=unrelated-stock-session");
  expect(html).not.toContain("session=latest-signal-session");
});

test("a frozen audit warning opens the matching strategy disclosure at the cockpit knowledge boundary", () => {
  const alert = { symbol: stock.symbol, strategy: "甲 & 乙", kind: "disclosure_adverse", message: "否定意见", at: portfolio.knownAt };
  const html = renderToStaticMarkup(
    <PortfolioPanels data={{ ...portfolio, alerts: [alert] }} editable={false} onChange={() => {}} />,
  );
  const href = html.match(/href="([^"]+)">查看甲 &amp; 乙审计披露<\/a>/)?.[1];
  expect(href).toBeTruthy();
  const query = new URLSearchParams(href!.slice(1).replaceAll("&amp;", "&"));
  expect(Object.fromEntries(query)).toMatchObject({
    panel: "risk", section: "disclosures", symbol: stock.symbol, mode: portfolio.mode, strategy: alert.strategy,
    asOf: portfolio.asOf, knownAt: portfolio.knownAt,
  });
});
test("a frozen announcement coverage warning opens its strategy and shows the real cutoff and failed source", () => {
  const alert = {
    symbol: stock.symbol, strategy: "甲 & 乙", kind: "announcement_failed", message: "公司公告查询失败",
    at: portfolio.knownAt, coverage: {
      source: "anns_d", state: "failed" as const, reason: "来源查询失败", from: "2026-11-02", to: portfolio.asOf,
      checkedAt: portfolio.knownAt, firstSeenAt: null, dataVersion: null, count: null,
    },
  };
  const html = renderToStaticMarkup(<PortfolioPanels data={{ ...portfolio, alerts: [alert] }} editable={false} onChange={() => {}} />);
  const href = html.match(/href="([^"]+)">查看甲 &amp; 乙持仓公告<\/a>/)?.[1];
  expect(href).toBeTruthy();
  const p = new URLSearchParams(href!.slice(1).replaceAll("&amp;", "&"));
  expect(Object.fromEntries(p)).toMatchObject({ section: "announcements", strategy: alert.strategy, mode: portfolio.mode,
    symbol: stock.symbol, asOf: portfolio.asOf, knownAt: portfolio.knownAt });
  for (const text of ["公告采集覆盖","anns_d",alert.coverage.reason]) expect(html).toContain(text);
  expect(html).not.toContain("区间内未返回公告");
});
test("frozen portfolio discloses missing cash and sees other holdings' risks before rotating", () => {
  const html = renderToStaticMarkup(
    <PortfolioPanels data={portfolio} editable={false} onChange={() => {}} />,
  );
  for (const value of [
    "行情监控逾期",
    "#view=monitor&amp;symbol=601398.SH",
    "暂停轮播",
    "筛选持仓股票",
    "S1 · 候选",
    "缠论专项研究信号", "信号可见于", "工具留存于", "来源 analyze_chan", "引擎 chanlun-library-v1",
    "信号规则 A06-test", "证据 e13", "task=source-run&amp;view=report", "查看来源报告",
    "301.2",
    "现金与总资产待核实",
    "task=r&amp;view=report",
  ])
    expect(html).toContain(value);
  expect(html).not.toContain("加入关注");
  expect(html).not.toContain("取消关注");
});

test("an earlier frozen portfolio links to the source run only, and an empty signal has no evidence link", () => {
  function renderSignal(signal: CockpitStock["signal"]) {
    return renderToStaticMarkup(<PortfolioPanels data={{ ...portfolio, holdings: [{ ...stock, signal }], watchlist: [] }}
      editable={false} onChange={() => {}} />);
  }
  const early = renderSignal({ ...stock.signal!, reportAvailable: false });
  expect(early).toContain("task=source-run&amp;view=overview");
  expect(early).not.toContain("查看来源报告");
  const empty = renderSignal(null);
  expect(empty).toContain("暂无留存信号");
  expect(empty).not.toContain("task=source-run");
  expect(empty).not.toContain("analyze_chan");
});

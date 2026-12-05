import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type MinuteReceiptReport, MinuteReceiptTable } from "../src/MinuteReceiptPanel";

const report: MinuteReceiptReport = {
  tradeDate: "2026-12-02",
  symbol: "601398.SH",
  knownAt: "2026-12-04T10:15:53Z",
  dataVersion: null,
  listedStocks: 1,
  unknownCalendarStocks: 0,
  dueMinutes: 240,
  historyExpired: false,
  historyUnavailable: false,
  onTimeThresholdSeconds: 60,
  rows: [
    {
      minute: "09:35",
      due: true,
      expected: 1,
      onTimeLive: 0,
      lateLive: 0,
      repair: 0,
      historical: 1,
      unverified: 0,
      packetOnly: 0,
      unknownPacket: 0,
      missing: 0,
      outsideExpected: 0,
      maxLiveDelayMs: null,
      firstPublishedAt: "2026-12-04T10:15:53Z",
      endpoint: "stk_mins",
    },
  ],
};
test("shows the historical receipt timestamp and endpoint alongside live and gap columns", () => {
  const html = renderToStaticMarkup(<MinuteReceiptTable report={report} />);
  for (const label of [
    "准时实时",
    "延迟实时",
    "历史入库",
    "临时回补",
    "缺口",
    "09:35",
    "stk_mins",
    "2026-12-04T10:15:53Z",
  ])
    expect(html).toContain(label);
});
test("a physical retention limit does not date the expiry retroactively", () => {
  const html = renderToStaticMarkup(<MinuteReceiptTable report={{ ...report, historyUnavailable: true }} />);
  expect(html).toContain("现有档案无法还原");
  expect(html).not.toContain("截至观察时刻已确认分钟版本过期");
});
test("links packet-only receipts to the matching stock and original acquisition date", () => {
  const html = renderToStaticMarkup(
    <MinuteReceiptTable
      report={{
        ...report,
        rows: [{ ...report.rows[0], historical: 0, packetOnly: 1 }],
      }}
    />,
  );
  expect(html).toContain("监控首次确认该包已提交的时刻");
  expect(html).toContain("symbol=601398.SH&amp;minuteDate=2026-12-02&amp;minuteView=recovery");
});

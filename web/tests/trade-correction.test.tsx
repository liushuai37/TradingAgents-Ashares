import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { correctionIntent, CorrectionHistory } from "../src/TradeCorrections";
import { ProposalReview } from "../src/SessionProposals";
import { LedgerFacts } from "../src/SessionTrades";
import type { Trade } from "../src/review-data";

const fill: Trade = {
  id: "fill-1",
  mode: "offline",
  symbol: "601398.SH",
  strategy: "价值",
  sessionId: "s-1",
  date: "2026-12-01",
  time: "10:15:04",
  side: "buy",
  quantity: 100,
  price: 8.1254,
  fees: 0.5,
  judgment: "首次录入",
  taskId: "r-1",
  evidence: "e1",
  researchDate: "2026-11-30",
  researchTiming: "prior",
  researchAvailableAt: null,
};
const updated = { ...fill, quantity: 200, judgment: "按交割单核实" };
const event = {
  tradeId: fill.id,
  revision: 2,
  recordedAt: "2026-12-03T02:00:00Z",
  reason: "交割单数量",
  previous: fill,
  replacement: updated,
};
test("correction retries bind to the same reason, reviewed version and replacement, preserving only permitted fields", () => {
  const form = new FormData();
  for (const key of ["date", "time", "side", "quantity", "price", "fees", "judgment"] as const)
    form.set(key, String(updated[key]));
  form.set("reason", event.reason);
  const intent = correctionIntent(fill, 1, form, false);
  const draft = JSON.parse(intent.body);
  expect(draft.expectedRevision).toBe(1);
  expect(draft.replacement).toEqual({
    mode: "offline",
    symbol: "601398.SH",
    strategy: "价值",
    sessionId: "s-1",
    taskId: "r-1",
    evidence: "e1",
    date: updated.date,
    time: updated.time,
    side: "buy",
    quantity: 200,
    price: "8.1254",
    fees: "0.5",
    judgment: updated.judgment,
  });
  expect(correctionIntent(fill, 1, form, false, intent)).toBe(intent);
  expect(correctionIntent(fill, 2, form, false, intent).key).not.toBe(intent.key);
  expect(JSON.parse(correctionIntent(fill, 1, form, true, intent).body).replacement).toBeNull();
  form.set("reason", "   ");
  expect(() => correctionIntent(fill, 1, form, true)).toThrow();
});
test("a void preserves the original, replacement and void reason in the visible history", () => {
  const html = renderToStaticMarkup(
    <CorrectionHistory
      history={{
        tradeId: fill.id,
        revision: 3,
        original: fill,
        corrections: [
          event,
          { ...event, revision: 3, previous: updated, replacement: null, reason: "重复录入" },
        ],
      }}
    />,
  );
  for (const text of [
    "原始记录",
    "首次录入",
    "按交割单核实",
    "交割单数量",
    "重复录入",
    "作废",
    "8.1254",
    "200",
    "100",
  ])
    expect(html).toContain(text);
});
test("a correction proposal shows original and proposed terms and requires a separate user decision", () => {
  const item = {
    id: "p-1",
    sessionId: "s-1",
    runId: "r-1",
    status: "pending" as const,
    operation: "correct_trade" as const,
    payload: {
      ...event,
      replacement: updated,
      expectedRevision: 1,
      mode: fill.mode,
      symbol: fill.symbol,
      strategy: fill.strategy,
    },
    requestedAt: event.recordedAt,
    expiresAt: event.recordedAt,
    decidedAt: null,
    resultId: null,
  };
  const html = renderToStaticMarkup(
    <ProposalReview
      item={item}
      scope={item.sessionId}
      archived={false}
      pending={false}
      decide={() => {
        throw Error("unrequested decision");
      }}
    />,
  );
  for (const text of [
    "成交编号",
    "fill-1",
    "依据版本",
    "更正原因",
    "交割单数量",
    "首次录入",
    "按交割单核实",
    "确认成交更正",
    "拒绝提案",
  ])
    expect(html).toContain(text);
  const asVoid = { ...item, payload: { ...item.payload, replacement: null } };
  const props = { scope: item.sessionId, archived: false, pending: false, decide: () => {} };
  expect(renderToStaticMarkup(<ProposalReview {...props} item={asVoid} />)).toContain("作废整笔成交");
  expect(renderToStaticMarkup(<ProposalReview {...props} item={asVoid} archived />)).not.toContain(
    "确认成交更正",
  );
  expect(
    renderToStaticMarkup(
      <ProposalReview {...props} item={{ ...item, payload: { ...item.payload, previous: null } }} />,
    ),
  ).not.toContain("确认成交更正");
});

test("session fills keep correction messages separate and frozen facts do not open the live trade", () => {
  const data = {
    asOf: fill.date,
    sessionQuantity: 0,
    stockQuantity: 0,
    trades: [],
    voidedTrades: [{ ...fill, revision: 3, correctedAt: event.recordedAt, correctionReason: "重复登记" }],
    messages: ["trade.recorded", "trade.corrected", "trade.voided"].map((type) => ({
      type,
      tradeId: fill.id,
      actualAt: fill.date,
      recordedAt: event.recordedAt,
      text: type,
    })),
  };
  const current = renderToStaticMarkup(<LedgerFacts data={data} />);
  for (const marker of [
    "trade.recorded",
    "trade.corrected",
    "trade.voided",
    "重复登记",
    "打开作废记录",
    "trade=fill-1",
  ])
    expect(current).toContain(marker);
  expect(renderToStaticMarkup(<LedgerFacts data={{ ...data, knownAt: event.recordedAt }} />)).not.toContain(
    "打开作废记录",
  );
});

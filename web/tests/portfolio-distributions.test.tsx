import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type DistributionPreview,
  distributionInput,
  distributionIntent,
  isDistributionPreview,
  matchesDistribution,
} from "../src/distribution-data";
import { DistributionEntry, DistributionHistory } from "../src/PortfolioDistributions";
import { ProposalReview } from "../src/SessionProposals";
import { LedgerFacts } from "../src/SessionTrades";

const raw = {
  recordDate: "2026-11-20",
  creditDate: "2026-11-25",
  cashAmount: "010.01",
  bonusShares: "1",
  reference: "  银行到账 #7  ",
};
function form(extra: Partial<typeof raw> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ ...raw, ...extra })) data.set(key, value);
  return data;
}
const input = distributionInput("offline", "601398.SH", form(), "2026-12-02");
const preview: DistributionPreview = {
  ...input,
  totalRecordShares: 300,
  allocations: [
    {
      strategy: "均线",
      recordShares: 100,
      cashAmount: "3.34",
      bonusShares: 0,
      sessionId: "s-1",
      cycleId: "c-1",
      creditSessionId: null,
      creditCycleId: null,
    },
    {
      strategy: "海龟",
      recordShares: 200,
      cashAmount: "6.67",
      bonusShares: 1,
      sessionId: "s-2",
      cycleId: "c-2",
      creditSessionId: "s-3",
      creditCycleId: "c-3",
    },
  ],
};

test("captures the broker credit precisely and rejects impossible dates, negative quantities and empty credits", () => {
  expect(input.cashAmount).toBe("10.01");
  expect(input.reference).toBe("银行到账 #7");
  expect(
    distributionInput("offline", "601398.SH", form({ cashAmount: "99999999999999.99" }), "2026-12-02")
      .cashAmount,
  ).toBe("99999999999999.99");
  for (const extra of [
    { recordDate: "2026-12-01" },
    { creditDate: "2026-12-03" },
    { cashAmount: "0.001" },
    { bonusShares: "1.5" },
    { cashAmount: "0", bonusShares: "0" },
    { reference: " " },
  ])
    expect(() => distributionInput("offline", "601398.SH", form(extra), "2026-12-02")).toThrow();
});
test("retries confirm the inspected allocation with the same idempotency key", () => {
  expect(matchesDistribution(preview, input)).toBe(true);
  const intent = distributionIntent(preview);
  expect(JSON.parse(intent.body)).toEqual({ ...input, expectedAllocations: preview.allocations });
  expect(distributionIntent(preview, intent)).toBe(intent);
  const alternate = {
    ...preview,
    allocations: preview.allocations.map((x) => ({ ...x, strategy: `${x.strategy}-1` })),
  };
  expect(distributionIntent(alternate, intent).key).not.toBe(intent.key);
  expect(matchesDistribution({ ...preview, mode: "tushare" }, input)).toBe(false);
  expect(isDistributionPreview({ ...preview, totalRecordShares: 301 })).toBe(false);
  expect(isDistributionPreview({ ...preview, cashAmount: "9.99" })).toBe(false);
});
test("separates the entry form from immutable portfolio distributions and keeps historical session links scoped", () => {
  const entry = renderToStaticMarkup(<DistributionEntry mode="offline" onSaved={() => {}} />);
  expect(entry).toContain("预览策略分摊");
  expect(entry).not.toContain("确认按此分摊入账");
  const html = renderToStaticMarkup(
    <DistributionHistory
      events={[{ ...preview, id: "receipt-1", recordedAt: "2026-12-01T01:00:00Z" }]}
      boundary={{ asOf: "2026-12-01", knownAt: "2026-12-01T09:00:00+08:00" }}
    />,
  );
  for (const text of [
    "均线",
    "海龟",
    "3.34",
    "6.67",
    "s-1",
    "s-3",
    "receipt-1",
    "knownAt=2026-12-01T09%3A00%3A00%2B08%3A00",
    "银行到账 #7",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("预览策略分摊");
});
test("distribution proposals expose strategy allocations for manual approval and suppress confirmation of incomplete terms", () => {
  const item = {
    id: "p",
    sessionId: "s",
    runId: "r",
    operation: "record_distribution" as const,
    status: "pending" as const,
    payload: { ...preview },
    requestedAt: "now",
    expiresAt: "later",
    decidedAt: null,
    resultId: null,
  };
  const render = (payload: Record<string, unknown>) =>
    renderToStaticMarkup(
      <ProposalReview
        item={{ ...item, payload }}
        scope="s"
        archived={false}
        pending={false}
        decide={() => {}}
      />,
    );
  expect(render(item.payload)).toContain("确认登记分红送转");
  expect(render(item.payload)).toContain("登记日持股与到账分摊");
  expect(render({ ...item.payload, allocations: [] })).not.toContain("确认登记分红送转");
});
test("the registration session owns the allocated cash while a separate receiving session owns credited shares", () => {
  const ledger = {
    asOf: "2026-12-01",
    knownAt: "2026-12-01T09:00:00+08:00",
    trades: [],
    messages: [],
    stockQuantity: 301,
    distributions: [{ ...preview, id: "broker-id", recordedAt: "2026-12-01T01:00:00Z" }],
  };
  const render = (sessionId: string, sessionQuantity: number) =>
    renderToStaticMarkup(<LedgerFacts data={{ ...ledger, sessionId, sessionQuantity }} />);
  const source = render("s-2", 0),
    credit = render("s-3", 1);
  expect(source).toContain("6.67");
  expect(source).toContain("到账持仓会话");
  expect(source).not.toContain("3.34");
  expect(credit).toContain("登记日持仓会话");
  expect(credit).not.toContain("6.67");
  expect(credit).toContain("knownAt=2026-12-01T09%3A00%3A00%2B08%3A00");
  expect(render("unrelated-session", 0)).not.toContain("本会话关联的分红送转");
});

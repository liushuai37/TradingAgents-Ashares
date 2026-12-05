import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { JournalEvents } from "../src/SessionJournal";
import { ProposalReview } from "../src/SessionProposals";
import { RunEntry } from "../src/SessionsPage";
import { LedgerFacts } from "../src/SessionTrades";
import { followupIntent, sessionHref, sessionRoute } from "../src/session-data";
import { sample, taskHref, workspacePage } from "../src/task-data";

test("a session deep link preserves its stock, run and history page when opened directly", () => {
  expect(workspacePage("sessions", true)).toBe("sessions");
  const route = {
    symbol: "601398.SH",
    session: "s-1",
    run: "r-3",
    page: 2,
    asOf: "2026-12-02",
    knownAt: "2026-12-02T12:14:22Z",
  };
  expect(sessionRoute(sessionHref(route))).toEqual(route);
  expect(sessionRoute(sessionHref({ ...route, run: "" }))).toEqual({ ...route, run: "" });
  expect(sessionHref({ run: "r-3" })).toBe("#view=sessions");
});

test("a retry reuses an identical intent and cutoff, and passes only the permitted user fields", () => {
  const intent = followupIntent("  复核成交情况  ", "2026-12-01", "2026-12-02");
  expect(JSON.parse(intent.body)).toEqual({ question: "复核成交情况", date: "2026-12-01" });
  expect(followupIntent("复核成交情况", "2026-12-01", "2026-12-02", intent)).toBe(intent);
  const detached = followupIntent("复核成交情况", "2026-12-01", "2026-12-02", intent, false);
  expect(JSON.parse(detached.body).frameworkInstanceIds).toEqual([]);
  expect(detached.key).not.toBe(intent.key);
  expect(followupIntent("复核成交情况", "2026-12-01", "2026-12-02", detached, false)).toBe(detached);
  expect(followupIntent("复核成交情况", "2026-12-02", "2026-12-02", intent).key).not.toBe(intent.key);
  for (const date of ["2026-02-31", "2026-12-03"]) {
    expect(() => followupIntent("复核", date, "2026-12-02")).toThrow();
  }
  expect(() => followupIntent(" ", "2026-12-02", "2026-12-02")).toThrow();
});

test("session history opens each run's own frozen records and only offers finished reports", () => {
  const run = { id: "r2", runNumber: 2, status: "succeeded" as const, input: sample };
  const history = sessionHref({ session: "s1", run: run.id });
  const html = renderToStaticMarkup(<RunEntry task={run} journalHref={history} />);
  expect(html).toContain(taskHref("r2", "report").replaceAll("&", "&amp;"));
  expect(html).toContain(taskHref("r2", "flow").replaceAll("&", "&amp;"));
  expect(html).toContain(history.replaceAll("&", "&amp;"));
  expect(
    renderToStaticMarkup(<RunEntry task={{ ...run, status: "failed" }} journalHref={history} />),
  ).not.toContain("研究报告");
});

test("journal displays the original final answer and sequence, including literal markup as text", () => {
  const html = renderToStaticMarkup(
    <JournalEvents
      events={[
        {
          v: 1,
          ts: "2026-12-02T01:00:00Z",
          seq: 7,
          session: "engine-session",
          turn: "t1",
          event: {
            type: "turn.completed",
            answer: "<b>已核对</b>",
            durationMs: 1000,
            usage: { inputTokens: 8, outputTokens: 12 },
          },
        },
      ]}
    />,
  );
  expect(html).toContain("#7");
  expect(html).toContain("研究完成");
  expect(html).toContain("&lt;b&gt;已核对&lt;/b&gt;");
});

test("session ledger distinguishes stock and session balances and preserves both trade timestamps", () => {
  const partial = renderToStaticMarkup(
    <LedgerFacts
      data={{
        asOf: "2026-12-02",
        stockQuantity: null,
        sessionQuantity: 0,
        trades: [],
        messages: [],
        unknownRecordedAtCount: 1,
      }}
    />,
  );
  expect(partial).toContain("数量待核实");
  expect(partial).toContain("0 股");
  const html = renderToStaticMarkup(
    <LedgerFacts
      data={{
        asOf: "2026-12-02",
        sessionQuantity: 100,
        stockQuantity: 350,
        unknownRecordedAtCount: 1,
        trades: [
          {
            id: "test-fill",
            symbol: "601398.SH",
            mode: "offline",
            date: "2026-11-20",
            time: "10:00",
            side: "buy",
            quantity: 100,
            price: 5,
            fees: 1,
            judgment: "",
            taskId: null,
            evidence: null,
            researchDate: null,
            researchTiming: "unlinked",
            researchAvailableAt: null,
            actualAt: "2026-11-20T10:00:00+08:00",
            recordedAt: "2026-12-01T01:00:00Z",
          },
        ],
        messages: [
          {
            type: "trade.recorded",
            tradeId: "test-fill",
            actualAt: "2026-11-20T10:00:00+08:00",
            recordedAt: null,
            text: "实际买入",
          },
        ],
      }}
    />,
  );
  for (const expected of [
    "350 股",
    "100 股",
    "2026-11-20T10:00:00+08:00",
    "2026-12-01T01:00:00Z",
    "实际买入",
    "缺少录入时刻",
  ]) {
    expect(html).toContain(expected);
  }
});

test("proposals expose exact terms and permit a decision only in the originating active session", () => {
  const item = {
    id: "proposal",
    sessionId: "actual-session",
    runId: "actual-run",
    operation: "record_trade" as const,
    status: "pending" as const,
    payload: {
      mode: "offline",
      strategy: "alpha",
      symbol: "601398.SH",
      date: "2026-11-20",
      time: "10:05",
      side: "buy",
      quantity: 100,
      price: "4.90",
      fees: "0.50",
      judgment: "实盘已成交",
    },
    requestedAt: "2026-12-01T01:02:00Z",
    expiresAt: "2026-12-02T01:02:00Z",
    decidedAt: null,
    resultId: null,
  };
  let calls = 0;
  const props = {
    item,
    scope: "actual-session",
    archived: false,
    pending: false,
    decide: () => {
      calls++;
    },
  };
  const html = renderToStaticMarkup(<ProposalReview {...props} />);
  for (const value of [
    "确认登记实际成交",
    "拒绝提案",
    "离线账户",
    "alpha",
    "4.90",
    "0.50",
    "2026-11-20 10:05",
    "实盘已成交",
  ])
    expect(html).toContain(value);
  for (const restricted of [
    { ...props, archived: true },
    { ...props, scope: "other" },
    { ...props, item: { ...item, status: "confirmed" as const } },
  ]) {
    expect(renderToStaticMarkup(<ProposalReview {...restricted} />)).not.toContain("确认登记实际成交");
  }
  expect(calls).toBe(0);
});

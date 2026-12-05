import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { renderHistoryRead, renderHistorySearch } from "../src/web/extensions/history-retrieval.js";
import { openSessionMcp } from "../src/web/extensions/mcp.js";

test("supervised historical MCP reads only this run's authorized search hits", async () => {
  const symbol = "601398.SH",
    asOf = "2026-12-02",
    knownAt = asOf + "T07:10:00.000012Z";
  const hit = {
    symbol,
    mode: "tushare",
    sessionId: "old-session",
    runId: "old-run",
    date: "2026-11-27",
    question: "比较当时的判断",
    createdAt: "2026-11-27T07:00:00Z",
    firstKnownAt: "2026-11-27T07:00:00Z",
    reportKnownAt: "2026-11-27T07:10:00Z",
    reportAvailable: true,
    frameworks: [],
    methods: [],
    signals: [],
    materials: [],
    outcome: null,
    facetCounts: { frameworks: 0, methods: 0, materials: 0, signals: 0 },
  };
  let row: Omit<typeof hit, "createdAt" | "reportKnownAt"> & {
    createdAt: string | null;
    reportKnownAt: string | null;
  } = hit;
  let answerRun = hit.runId;
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const path = req.url ?? "";
    calls.push(path);
    assert.equal(req.method, "POST");
    assert.equal(req.headers["x-research-run-lease"], "fixture-lease");
    assert.ok(path.startsWith("/api/research/sessions/current-session/runs/current-run/history/"));
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    assert.equal(body.knownAt, undefined);
    if (path.endsWith("/search")) {
      assert.equal(body.frameworkId, "turtle");
      res.end(
        JSON.stringify({
          knownAt,
          offset: 0,
          items: [row, { ...hit, runId: "modern-run" }],
          nextOffset: null,
        }),
      );
    } else {
      assert.equal(body.runId, hit.runId);
      res.end(
        JSON.stringify({
          knownAt,
          sessionId: hit.sessionId,
          runId: answerRun,
          reportExcerpt: "旧研究收盘 9.10",
          sources: [{ ref: "e1", kind: "framework", label: "冻结行情", excerpt: "9.10" }],
          nextOffset: null,
        }),
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env = {
    RESEARCH_RUN_ID: "current-run",
    RESEARCH_SESSION_ID: "current-session",
    RESEARCH_AS_OF: asOf,
    RESEARCH_PROPOSAL_LEASE: "fixture-lease",
    RESEARCH_CONSOLE_URL: `http://127.0.0.1:${address.port}`,
  };
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    const connection = await openSessionMcp(asOf, undefined, { symbol, mode: "tushare", historyOnly: true });
    assert.ok(connection);
    try {
      assert.deepEqual(connection.tools.map((t) => t.name).sort(), [
        "read_research_history",
        "search_research_history",
      ]);
      const search = connection.tools.find((t) => t.name === "search_research_history")!;
      const read = connection.tools.find((t) => t.name === "read_research_history")!;
      const ctx = { signal: new AbortController().signal };
      await assert.rejects(read.run({ runId: hit.runId }, ctx));
      await assert.rejects(search.run({ to: "2026-12-03" }, ctx));
      await assert.rejects(search.run({ frameworkId: "turtle", knownAt: asOf }, ctx));
      assert.equal(calls.length, 0);
      row = { ...hit, symbol: "600519.SH" };
      await assert.rejects(search.run({ frameworkId: "turtle" }, ctx));
      row = { ...hit, createdAt: asOf + "T07:10:00.000013Z" };
      await assert.rejects(search.run({ frameworkId: "turtle" }, ctx));
      const future = asOf + "T07:10:00.000013Z";
      row = { ...hit, createdAt: null, firstKnownAt: future };
      await assert.rejects(search.run({ frameworkId: "turtle" }, ctx));
      row = { ...hit, createdAt: null, reportKnownAt: future };
      await assert.rejects(search.run({ frameworkId: "turtle" }, ctx));
      row = { ...hit, createdAt: null, reportKnownAt: null, reportAvailable: false };
      await search.run({ frameworkId: "turtle" }, ctx);
      await assert.rejects(read.run({ runId: hit.runId }, ctx));
      row = { ...hit, createdAt: null };
      const mixed = await search.run({ frameworkId: "turtle" }, ctx);
      assert.deepEqual(
        (mixed.payload as { items: { runId: string; createdAt: string | null }[] }).items.map((r) => [
          r.runId,
          r.createdAt,
        ]),
        [
          [hit.runId, null],
          ["modern-run", hit.createdAt],
        ],
      );
      const result = await read.run({ runId: hit.runId }, ctx);
      assert.equal(result.provenance.as_of, hit.date);
      assert.match(JSON.stringify(result.payload), /旧研究收盘 9.10/);
      answerRun = "another-run";
      await assert.rejects(read.run({ runId: hit.runId }, ctx));
    } finally {
      await connection.close();
    }
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("large history matches expose counts, bounded excerpts and continuation offsets", () => {
  const date = "2026-12-02",
    knownAt = date + "T07:05:00Z";
  const row = {
    sessionId: "session",
    runId: "run",
    date,
    symbol: "601398.SH",
    mode: "tushare",
    createdAt: knownAt,
    firstKnownAt: knownAt,
    reportKnownAt: knownAt,
    question: "历史问题".repeat(500),
    reportAvailable: true,
    frameworks: [],
    methods: [],
    outcome: null,
    facetCounts: { signals: 1758, materials: 842, frameworks: 0, methods: 0 },
    signals: Array.from({ length: 8 }, () => ({ kind: "B3", status: "confirmed" })),
    materials: Array.from({ length: 8 }, () => ({ id: "tool.example", version: "a".repeat(64) })),
  };
  const search = renderHistorySearch(
    { knownAt, offset: 3, nextOffset: 8, items: Array(5).fill(row) },
    { room: 750 },
  ).join("\n");
  assert.ok(search.length <= 750);
  assert.match(search, /信号 1758，资料 842/);
  assert.match(search, /offset=[45]/);
  const read = renderHistoryRead(
    {
      runId: "run",
      sessionId: "session",
      knownAt,
      firstKnownAt: knownAt,
      reportKnownAt: knownAt,
      date,
      symbol: row.symbol,
      mode: row.mode,
      offset: 5,
      nextOffset: 15,
      reportExcerpt: "报告".repeat(750),
      sources: Array.from({ length: 10 }, () => ({
        ref: "e7",
        kind: "framework",
        label: "原始来源",
        excerpt: "日线".repeat(256),
      })),
    },
    { room: 3000 },
  ).join("\n");
  assert.ok(read.length <= 3000);
  assert.match(read, /e7/);
  assert.match(read, /offset=7/);
});

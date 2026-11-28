import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultLogFilters, logRequest, logWindow } from "../src/log-query";
import RuntimeLogs, { RuntimeLogTable } from "../src/RuntimeLogs";
import { workspacePage } from "../src/task-data";

test("the workspace opens logs even when no tasks exist", () => {
  expect(workspacePage("logs", true)).toBe("logs");
  expect(workspacePage("logs", false)).toBe("logs");
  const initial = renderToStaticMarkup(<RuntimeLogs />);
  for (const text of ["正在读取运行日志", "最近 24 小时", "服务输出", "请求记录", "查询日志"]) {
    expect(initial).toContain(text);
  }
});

test("older pages keep the same 24-hour window and carry the server cursor and filters", () => {
  const bounds = logWindow(defaultLogFilters, Date.parse("2026-11-27T20:00:00Z"));
  const filters = {
    ...defaultLogFilters,
    kind: "request" as const,
    level: "ERROR" as const,
    source: "api" as const,
    query: " /api/a&b ",
  };
  const url = new URL(logRequest(filters, bounds, 145), "http://localhost");
  expect(url.pathname).toBe("/api/system/logs");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    since: "2026-11-26T20:00:00.000Z",
    until: "2026-11-27T20:00:00.000Z",
    limit: "50",
    kind: "request",
    level: "ERROR",
    source: "api",
    query: "/api/a&b",
    before: "145",
  });
  const first = new URL(logRequest(defaultLogFilters, bounds), "http://localhost");
  expect(first.searchParams.get("kind")).toBe("output");
  expect(first.searchParams.has("source")).toBe(false);
});

test("custom times are entered in Shanghai and the end must follow the start", () => {
  const filters = {
    ...defaultLogFilters,
    range: "custom" as const,
    start: "2026-11-28T00:15",
    end: "2026-11-28T08:30",
  };
  expect(logWindow(filters)).toEqual({
    since: "2026-11-27T16:15:00.000Z",
    until: "2026-11-28T00:30:00.000Z",
  });
  expect(() => logWindow({ ...filters, end: filters.start })).toThrow();
});

test("a service log displays Shanghai time, HTTP metadata including zero duration, and its task link", () => {
  const html = renderToStaticMarkup(
    <RuntimeLogTable
      logs={[
        {
          id: 1,
          timestamp: "2026-11-27T18:05:06Z",
          source: "api",
          level: "INFO",
          message: "请求完成",
          method: "GET",
          route: "/api/test",
          status: 200,
          durationMs: 0,
          taskId: "a/b",
        },
      ]}
    />,
  );
  for (const content of [
    "02:05:06",
    "GET",
    "/api/test",
    "200",
    "0 ms",
    "#task=a%2Fb&amp;view=flow",
    "请求完成",
  ]) {
    expect(html).toContain(content);
  }
});

test("application output preserves escaped multiline messages and discloses a traceback on demand", () => {
  const initial = renderToStaticMarkup(<RuntimeLogs />);
  for (const option of ["DEBUG", "CRITICAL", "研究引擎"]) expect(initial).toContain(option);
  const html = renderToStaticMarkup(
    <RuntimeLogTable
      logs={[
        {
          id: 2,
          timestamp: "2026-11-27T18:05:06.123Z",
          source: "engine",
          level: "CRITICAL",
          logger: "research.price",
          message: "first line\n  <img/>",
          traceback: "Traceback\n  File & Context",
        },
      ]}
    />,
  );
  for (const part of [
    "research.price",
    "02:05:06.123",
    "first line\n  &lt;img/&gt;",
    "<summary>异常堆栈</summary>",
    "Traceback\n  File &amp; Context",
    "CRITICAL",
    "研究引擎",
  ]) {
    expect(html).toContain(part);
  }
  expect(html).not.toContain("<img/>");
  expect(html).not.toMatch(/<details[^>]*\bopen\b/);
});

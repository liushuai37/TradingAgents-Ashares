import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { historyLocation, historyRequest, parseHistory } from "../src/history-query";
import { TaskActions } from "../src/TaskActions";
import { activeTask, advanceTask, sample, type Task, workspacePage } from "../src/task-data";

const sampleTask: Task = { id: "a", input: sample, status: "queued" };

test("task management links preserve filters and paginate at the service across the full history", () => {
  const filters = { symbol: "600519.SH", status: "failed" as const, page: 2 };
  expect(parseHistory(historyLocation(filters))).toEqual(filters);
  expect(historyRequest(filters)).toBe(
    "/api/research/tasks?limit=31&offset=30&symbol=600519.SH&status=failed",
  );
  expect(parseHistory("#view=history&symbol=000001.sz&page=-2")).toEqual({
    symbol: "000001.SZ",
    status: "",
    page: 1,
  });
  expect(workspacePage("settings", true)).toBe("settings");
});

test("first-page links omit empty filters and reject invalid page numbers and unknown status names", () => {
  const firstPage = { symbol: "", status: "" as const, page: 1 };
  expect(historyLocation(firstPage)).toBe("#view=history");
  expect(historyRequest(firstPage)).toBe("/api/research/tasks?limit=31&offset=0");
  for (const page of ["0", "-1", "2.5", "1e100", "9007199254740991", "bad"]) {
    expect(parseHistory(`#view=history&page=${page}&status=constructor`)).toEqual(firstPage);
  }
  expect(parseHistory("#view=history&page=1&symbol=%20600519%20&status=queued")).toEqual({
    page: 1,
    symbol: "600519",
    status: "queued",
  });
});

test("an older status notification cannot reopen a stopped or finished attempt", () => {
  expect(activeTask("cancelling")).toBe(true);
  expect(activeTask("cancelled")).toBe(false);
  expect(advanceTask({ ...sampleTask, status: "cancelling" }, { status: "running" }).status).toBe(
    "cancelling",
  );
  expect(advanceTask({ ...sampleTask, status: "cancelled" }, { status: "cancelling" }).status).toBe(
    "cancelled",
  );
  expect(advanceTask(sampleTask, { status: "running" }).status).toBe("running");
  const failure = advanceTask(sampleTask, { status: "failed", error: "模型中断" });
  expect(failure.error).toBe("模型中断");
  expect(advanceTask(failure, { status: "succeeded" })).toBe(failure);
  expect(advanceTask(failure, { status: "failed", retryIds: ["child"] }).retryIds).toEqual(["child"]);
});

test("attempt actions match queued, stopping, cancelled and historical completed tasks", () => {
  const actions = (status: Task["status"]) =>
    renderToStaticMarkup(
      <TaskActions
        task={{ ...sampleTask, status, retryOf: "original", retryIds: ["child"] }}
        onUpdate={() => {}}
        onCreate={() => {}}
      />,
    );
  expect(actions("queued")).toContain("取消排队");
  expect(actions("running")).toContain("停止研究");
  expect(actions("cancelling")).toContain("正在停止");
  expect(actions("cancelled")).toContain("重试研究");
  expect(actions("failed")).toContain("original");
  expect(actions("failed")).toContain("child");
  expect(actions("succeeded")).not.toContain("重试研究");
});

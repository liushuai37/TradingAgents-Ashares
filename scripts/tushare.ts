import { isCalendarDate } from "../src/contracts/dates.js";
import { TUSHARE_DATASETS } from "../src/data/ashares/catalog.js";
import { queryTushareDataset } from "../src/data/ashares/datasets.js";
import { loadInstruments } from "../src/data/ashares/instruments.js";
import { RotationSourceError } from "../src/data/ashares/rotation.js";
import { DataError } from "../src/data/errors.js";
import { serviceLog } from "../src/web/service-log.js";

const USAGE =
  "用法：tushare.ts --list、tushare.ts --instruments stock|index|industry 或 tushare.ts 数据集 [证券代码|-] 截止日 [起始日|-] [条数]。日期格式为 YYYY-MM-DD 或 YYYYMMDD。";
const MAX_OUTPUT = 1024 * 1024;
const MAX_DIRECTORY_OUTPUT = 16 * MAX_OUTPUT;
const messages: Record<string, string> = {
  invalid: "请检查证券代码、日期、数据集适用范围和条数（1 至 200）。",
  unsupported: "该数据集不支持此查询。",
  not_configured: "请在服务端配置 Tushare 凭据。",
  rejected: "Tushare 拒绝了请求，请检查凭据和数据集权限。",
  quota: "Tushare 配额已用尽。",
  rate_limited: "Tushare 请求过于频繁，请稍后再试。",
  no_data: "指定条件下没有记录。",
  unavailable: "暂时无法从 Tushare 获取可用数据。",
};

function date(text: string) {
  return text.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
}

function fail(kind: string, message: string, error?: unknown) {
  serviceLog("tushare.cli", kind === "unavailable" ? "ERROR" : "WARNING", `${kind} · ${message}`, error);
  process.stdout.write(`${JSON.stringify({ error: { kind, message } })}\n`);
  process.exitCode = 1;
}

function directory(args: string[]) {
  const kind = args[1];
  if (args.length !== 2 || (kind !== "stock" && kind !== "index" && kind !== "industry")) {
    return fail("invalid", "请选择股票、指数或行业指数目录。");
  }
  return loadInstruments(kind);
}

async function main(args: string[]) {
  if (args[0] === "--watch-calendar") {
    const [, from, to] = args;
    if (args.length !== 3 || !from || !to) return fail("invalid", "请提供上交所交易日历的起止日期。");
    const { watchCalendar } = await import("../src/data/ashares/market-calendar.js");
    return watchCalendar({ from: date(from), asOf: date(to) });
  }
  if (args[0] === "--execution-calendar") {
    const [, mode, symbol, from, asOf] = args;
    if (args.length !== 5 || (mode !== "offline" && mode !== "tushare") || !symbol || !from || !asOf)
      return fail("invalid", "请指定数据来源、标的与历史成交条件窗口。");
    const { executionCalendar } = await import("../src/data/ashares/execution-calendar.js");
    return executionCalendar(mode, symbol, from, asOf);
  }
  if (args[0] === "--market") {
    const [, kind, mode, from, asOf] = args;
    if (
      args.length !== 5 ||
      (kind !== "breadth" && kind !== "rotation") ||
      (mode !== "offline" && mode !== "tushare") ||
      !from ||
      !asOf
    )
      return fail("invalid", "请选择分析类别、数据来源和起止日期。");
    const { queryMarket } = await import("../src/data/ashares/market.js");
    return queryMarket(kind, { mode, from, asOf });
  }
  if (args[0] === "--comparison") {
    const [, mode, symbol, from, asOf, benchmark, industry] = args;
    if (
      args.length < 6 ||
      args.length > 7 ||
      (mode !== "offline" && mode !== "tushare") ||
      !symbol ||
      !from ||
      !asOf ||
      !benchmark
    )
      return fail("invalid", "请提供数据来源、股票、起止日期和市场基准。");
    const { queryComparison } = await import("../src/data/ashares/comparison.js");
    return queryComparison({ mode, symbol, from, asOf, benchmark, ...(industry ? { industry } : {}) });
  }
  if (!args.length || (args.length === 1 && args[0] === "--list")) {
    return { datasets: Object.entries(TUSHARE_DATASETS).map(([id, entry]) => ({ id, ...entry })) };
  }
  const dataset = args.shift();
  if (!dataset || !Object.hasOwn(TUSHARE_DATASETS, dataset)) {
    return fail("invalid", "未知数据集，请使用 --list 查看目录。");
  }
  const symbol = args[0] && !isCalendarDate(date(args[0])) ? args.shift() : undefined;
  const asOf = date(args.shift() ?? "");
  const start = args.shift();
  const from = start && start !== "-" ? date(start) : undefined;
  const count = args.shift();
  if (
    !isCalendarDate(asOf) ||
    (from && !isCalendarDate(from)) ||
    (count && !/^\d+$/.test(count)) ||
    args.length
  ) {
    return fail("invalid", USAGE);
  }
  return queryTushareDataset({
    dataset,
    ...(symbol && symbol !== "-" ? { symbol } : {}),
    asOf,
    ...(from ? { from } : {}),
    ...(count === undefined ? {} : { limit: Number(count) }),
  });
}

try {
  const started = performance.now();
  const args = process.argv.slice(2);
  const requested = args[0] ?? "--list";
  const isDirectory = args[0] === "--instruments";
  const result = await (isDirectory ? directory(args) : main(args));
  if (result) {
    const json = JSON.stringify(result);
    const maxBytes = isDirectory
      ? MAX_DIRECTORY_OUTPUT
      : args[0] === "--market"
        ? 8 * MAX_OUTPUT
        : MAX_OUTPUT;
    if (Buffer.byteLength(json) > maxBytes)
      fail(
        "too_large",
        isDirectory ? "证券目录超过服务端容量上限。" : "结果超过容量上限，请减少返回条数或缩短日期区间。",
      );
    else {
      process.stdout.write(`${json}\n`);
      serviceLog(
        "tushare.cli",
        "INFO",
        `${requested} 查询完成，耗时 ${Math.round(performance.now() - started)} ms`,
      );
    }
  }
} catch (error) {
  if (error instanceof RotationSourceError) {
    fail(error.kind, error.message, error.cause);
  } else if (
    error instanceof DataError &&
    process.argv[2] === "--market" &&
    (error.kind === "invalid" || error.kind === "no_data")
  ) {
    fail(
      error.kind,
      error.kind === "invalid"
        ? "请核对查询区间、市场样本范围和上海截止日。"
        : "所选区间没有可用的市场记录。",
      error,
    );
  } else if (error instanceof DataError && error.details.code === "industry_required") {
    fail("invalid", "无法确认覆盖整个区间的申万一级行业，请手动选择行业基准或缩短日期区间。", error);
  } else if (error instanceof DataError && process.argv[2] === "--comparison" && error.kind === "no_data") {
    fail("no_data", "该股票及所选基准在区间内不足两个共同有效的交易日。请调整日期或基准。", error);
  } else if (error instanceof DataError && process.argv[2] === "--comparison" && error.kind === "invalid") {
    fail("invalid", "请核对股票、指数和起止日期。区间最多 366 个自然日，截止日不得晚于上海当地日期。", error);
  } else {
    const kind =
      error instanceof DataError && Object.hasOwn(messages, error.kind) ? error.kind : "unavailable";
    fail(kind, messages[kind] ?? "行情查询失败。", error);
  }
}

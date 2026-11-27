import { isCalendarDate } from "../src/contracts/dates.js";
import { TUSHARE_DATASETS } from "../src/data/ashares/catalog.js";
import { queryTushareDataset } from "../src/data/ashares/datasets.js";
import { loadInstruments } from "../src/data/ashares/instruments.js";
import { DataError } from "../src/data/errors.js";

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

function fail(kind: string, message: string) {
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
  const args = process.argv.slice(2);
  const isDirectory = args[0] === "--instruments";
  const result = await (isDirectory ? directory(args) : main(args));
  if (result) {
    const json = JSON.stringify(result);
    if (Buffer.byteLength(json) > (isDirectory ? MAX_DIRECTORY_OUTPUT : MAX_OUTPUT))
      fail(
        "too_large",
        isDirectory ? "证券目录超过服务端容量上限。" : "结果超过 1 MiB，请减少返回条数或缩短日期区间。",
      );
    else process.stdout.write(`${json}\n`);
  }
} catch (error) {
  const kind = error instanceof DataError && Object.hasOwn(messages, error.kind) ? error.kind : "unavailable";
  fail(kind, messages[kind] ?? "行情查询失败。");
}

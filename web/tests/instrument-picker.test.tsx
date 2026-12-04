import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { InstrumentPicker } from "../src/InstrumentPicker";
import { DirectoryFeedback, DirectoryOptions, DirectoryPagination } from "../src/InstrumentResults";
import {
  enterChoice,
  instrumentMetadata,
  instrumentPagePath,
  keyCommand,
  lookupInstrument,
  manualSymbol,
  moveOption,
  readDirectory,
  rememberInstrument,
} from "../src/instrument-search";

test("editing a symbol clears the old value until the text is a complete code for this directory", () => {
  expect(manualSymbol("stock", " 平安 ")).toBe("");
  expect(manualSymbol("stock", "000001")).toBe("");
  expect(manualSymbol("stock", " 000001.sz ")).toBe("000001.SZ");
  expect(manualSymbol("industry", "801780.si")).toBe("801780.SI");
  expect(manualSymbol("industry", "000001.SZ")).toBe("");
});

test("directory requests preserve Unicode search terms, paging and instrument scope", () => {
  const url = new URL(instrumentPagePath("index", "中证 & 500", 20), "http://localhost");
  expect(url.pathname).toBe("/api/data/tushare/instruments");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    kind: "index",
    q: "中证 & 500",
    offset: "20",
    limit: "20",
  });
});

test("an inaccessible directory reports the server detail while a healthy page retains the selected symbols", async () => {
  const page = {
    items: [{ symbol: "ABC.CSI", name: "指数" }],
    total: 1,
    updatedAt: "2026-11-27T00:00:00Z",
    stale: false,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      return new URL(request.url).pathname === "/available"
        ? Response.json(page)
        : Response.json({ detail: "目录积分不足" }, { status: 403 });
    },
  });
  try {
    const signal = new AbortController().signal;
    expect(await readDirectory(new URL("available", server.url).href, signal)).toEqual({ page });
    expect(await readDirectory(new URL("denied", server.url).href, signal)).toEqual({
      error: "目录积分不足",
    });
  } finally {
    await server.stop();
  }
});

test("the results list distinguishes the focused row from the selected row and announces its scope", () => {
  const items = [
    { symbol: "000001.SZ", name: "平安银行", market: "SZSE", status: "L" },
    { symbol: "601318.SH", name: "中国平安" },
  ];
  const html = renderToStaticMarkup(
    <DirectoryOptions
      id="symbols"
      label="股票搜索结果"
      items={items}
      active={1}
      value="000001.SZ"
      loading={false}
      onPick={() => {}}
    />,
  );
  for (const part of [
    'role="listbox"',
    'aria-label="股票搜索结果"',
    'aria-busy="false"',
    'id="symbols-000001.SZ" aria-selected="true"',
    'id="symbols-601318.SH" aria-selected="false" data-active="true"',
    "深交所 · 上市",
  ])
    expect(html).toContain(part);
});

test("arrow navigation starts at either end without referencing an absent row", () => {
  expect(moveOption(-1, 3, 1)).toBe(0);
  expect(moveOption(-1, 3, -1)).toBe(2);
  expect(moveOption(2, 3, 1)).toBe(2);
  expect(moveOption(0, 3, -1)).toBe(0);
  expect(moveOption(-1, 0, 1)).toBe(-1);
});

test("IME confirmation and ordinary form submission pass through; an open list consumes entry and escape", () => {
  expect(keyCommand("Enter", true, true)).toBeNull();
  expect(keyCommand("Enter", false, false)).toBeNull();
  expect(keyCommand("Enter", true, false)).toBe("choose");
  expect(keyCommand("Escape", true, false)).toBe("close");
  expect(keyCommand("Tab", true, false)).toBeNull();
  expect(keyCommand("ArrowDown", false, false)).toBe("next");
  expect(keyCommand("ArrowUp", false, false)).toBe("previous");
  const item = { name: "示例", symbol: "000001.SZ" };
  expect(enterChoice([item], 0, 300, "")).toBe(item);
  expect(enterChoice([item], -1, 1, "示")).toBe(item);
  expect(enterChoice([item], -1, 1, "")).toBeUndefined();
  expect(enterChoice([item], -1, 300, "示")).toBeUndefined();
  expect(enterChoice([item], -1, 300, "")).toBeUndefined();
});

test("a linked code is a labeled, required, natively validated combobox even before loading", () => {
  const html = renderToStaticMarkup(
    <InstrumentPicker
      id="test-symbol"
      label="标的"
      kind="stock"
      value="000001.SZ"
      required
      onChange={() => {}}
    />,
  );
  for (const attribute of [
    'for="test-symbol"',
    'id="test-symbol"',
    'role="combobox"',
    'aria-expanded="false"',
    'value="000001.SZ"',
    "required",
    "pattern=",
  ])
    expect(html).toContain(attribute);
});

test("the selected name survives remounts and symbols with the same code across directories stay distinct", () => {
  rememberInstrument("stock", { name: "浦发银行", symbol: "600000.SH" });
  expect(lookupInstrument("stock", "600000.SH")?.name).toBe("浦发银行");
  expect(lookupInstrument("index", "600000.SH")).toBeUndefined();
  const html = renderToStaticMarkup(
    <InstrumentPicker id="reopened" kind="stock" value="600000.SH" onChange={() => {}} />,
  );
  expect(html).toContain("浦发银行");
});

test("SW metadata separates its classification from current publication status", () => {
  expect(instrumentMetadata({ name: "股票", symbol: "000001.SZ", market: "SZSE", status: "L" })).toBe(
    "深交所 · 上市",
  );
  expect(
    instrumentMetadata({ name: "行业", symbol: "801001.SI", market: "SW", level: "L3", category: "其他" }),
  ).toBe("申万 · 三级行业 · 其他");
  expect(
    instrumentMetadata({
      name: "行业",
      symbol: "801001.SI",
      level: "一级",
      category: "其他",
      published: false,
    }),
  ).toContain("一级 · 其他 · 当前未发布");
  expect(
    instrumentMetadata({
      name: "行业",
      symbol: "801001.SI",
      level: "一级",
      category: "一级",
      published: true,
    }),
  ).toBe("一级");
});

test("empty, stale, failed and paginated responses provide distinct visible feedback", () => {
  const page = {
    items: [],
    total: 0,
    stale: true,
    updatedAt: "2026-11-27T02:00:00Z",
    warnings: ["部分市场暂缺"],
  };
  const ready = renderToStaticMarkup(<DirectoryFeedback result={{ page }} onRetry={() => {}} />);
  for (const text of ["没有匹配项", "沿用上次成功目录", "部分市场暂缺"]) expect(ready).toContain(text);
  const failed = renderToStaticMarkup(
    <DirectoryFeedback result={{ error: "积分不足" }} onRetry={() => {}} />,
  );
  for (const text of ["积分不足", "重试", "完整代码"]) expect(failed).toContain(text);
  expect(renderToStaticMarkup(<DirectoryFeedback result={null} onRetry={() => {}} />)).toContain("正在读取");
  const paging = renderToStaticMarkup(
    <DirectoryPagination offset={20} count={3} total={23} onPage={() => {}} />,
  );
  for (const text of ["上一页", "下一页", "disabled", "23"]) expect(paging).toContain(text);
});

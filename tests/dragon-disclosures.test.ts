import { expect, test } from "bun:test";
import { addDays } from "../src/contracts/dates.js";
import { disclosureTool } from "../src/extensions/dragon-disclosures.js";

test("dragon disclosures preserve the period, ignore foreign rows and mark denied seats as unknown", async () => {
  const calls: string[] = [];
  const symbol = "000592.SZ",
    date = "2021-05-24";
  const fetcher: typeof fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body));
      const fields: string[] = req.fields.split(",");
      calls.push(req.api_name);
      if (req.api_name === "top_inst") return Response.json({ code: 2002 });
      let records: Record<string, unknown>[] = [];
      if (req.api_name === "trade_cal") {
        expect(req.params.exchange).toBe("SZSE");
        let day = addDays(date, -31);
        while (day <= date) {
          records.push({
            exchange: req.params.exchange,
            cal_date: day.replaceAll("-", ""),
            is_open: [0, 6].includes(new Date(day).getUTCDay()) ? 0 : 1,
          });
          day = addDays(day, 1);
        }
      } else {
        expect(req.params.ts_code).toBe(symbol);
        expect(req.params.trade_date <= "20210524").toBe(true);
        if (req.params.trade_date === "20210524")
          records = [
            { trade_date: "20210524", ts_code: symbol, reason: "原因", l_buy: 0 },
            { trade_date: "20210524", ts_code: "000001.SZ" },
            { trade_date: "20210525", ts_code: symbol },
          ];
      }
      return Response.json({
        code: 0,
        data: { fields, items: records.map((r) => fields.map((k) => r[k] ?? null)) },
      });
    },
    { preconnect: fetch.preconnect },
  );
  const tool = disclosureTool(
    { mode: "tushare", symbol, date, question: "查证" },
    { token: "fixture", fetch: fetcher },
  );
  const { payload } = await tool.run({}, { signal: new AbortController().signal });
  expect(payload.tradingDays.length).toBe(10);
  expect(payload.disclosures).toHaveLength(1);
  expect(payload.disclosures[0]?.l_buy).toBe(0);
  expect(payload.missingSeatDays).toEqual([date]);
  expect(payload.unverifiedDays).toEqual([date]);
  expect(payload.seats).toEqual([]);
  expect(calls.filter((n) => n === "top_list")).toHaveLength(10);
  expect(calls.filter((n) => n === "top_inst")).toHaveLength(1);
});

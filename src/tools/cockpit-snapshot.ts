import { z } from "zod";
import { defineTool } from "./tool.js";

const number = z.number().nullable().optional();
const string = z.string().nullable().optional();
export const COCKPIT = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  mode: z.enum(["offline", "tushare"]),
  asOf: z.iso.date(),
  knownAt: z.iso.datetime({ offset: true }),
  capturedAt: z.iso.datetime({ offset: true }),
  market: z.object({
    source: string,
    dataVersion: string,
    availableAt: string,
    basis: string,
    indices: z
      .array(
        z.object({
          symbol: z.string(),
          name: z.string(),
          close: number,
          changePct: number,
          asOf: string,
          status: string,
        }),
      )
      .max(6),
    venues: z
      .array(
        z.object({
          venue: z.string(),
          basis: string,
          listed: number,
          quoted: number,
          suspended: number,
          missing: number,
          up: number,
          down: number,
          flat: number,
          unknownDirection: number,
          upLimit: number,
          downLimit: number,
          amountYuan: number,
          volumeHands: number,
          coveragePct: number,
          calendarStatus: string,
        }),
      )
      .max(4),
  }),
  account: z.object({
    currency: string,
    cash: number,
    totalAssets: number,
    marketValue: number,
    positionPct: number,
    unrealized: number,
    realized: number,
    pnl: number,
    openingKnown: z.boolean().optional(),
  }),
});
export type CockpitRecord = z.infer<typeof COCKPIT>;

export function cockpitObservation(o: CockpitRecord) {
  const all = o.market.venues.find((v) => v.venue === "ALL");
  const display = (n: number | null | undefined, unit: string) =>
    n == null ? "未取得" : n.toLocaleString("zh-CN") + unit;
  return (
    `观察日 ${o.asOf}，知识时点 ${o.knownAt}。行情覆盖 ${display(all?.quoted, " 只")}，` +
    `上涨 ${display(all?.up, " 只")}，下跌 ${display(all?.down, " 只")}，已观察样本成交额 ${display(all?.amountYuan, " 元")}。` +
    `${o.mode === "offline" ? "离线演练账户" : "正式账户"}现金 ${display(o.account.cash, " 元")}，总资产 ${display(o.account.totalAssets, " 元")}。`
  );
}

export function cockpitTool(value: CockpitRecord) {
  return defineTool({
    name: "read_cockpit_snapshot",
    kind: "data",
    parallelSafe: true,
    description: "读取本轮明确绑定的驾驶舱快照，含指数、广度、量能、覆盖率和账户汇总。",
    input: z.strictObject({}),
    output: COCKPIT,
    async run() {
      const payload = COCKPIT.parse(value);
      return {
        payload,
        provenance: {
          source: "驾驶舱冻结观察",
          subject: "A 股市场与账户",
          as_of: payload.asOf,
        },
        summary: cockpitObservation(payload),
      };
    },
  });
}

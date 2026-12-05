import { z } from "zod";
import { DRAGON_DISCLOSURES } from "../extensions/dragon-disclosures.js";
import { afterTrigger, type AutomaticTrigger } from "./automatic-trigger.js";
import type { FrameworkSnapshot } from "./framework-snapshots.js";
import { defineTool } from "./tool.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.iso.datetime({ offset: true });
const day = z.iso.date();
const rawPacket = DRAGON_DISCLOSURES.omit({ notes: true, exchange: true }).extend({
  asOf: day,
  source: z.string().min(1),
  tradingDays: z.array(day).nonempty(),
  missingSeatDays: z.array(day),
});
const identity = {
  observationId: digest,
  symbol: z.string(),
  stateId: digest,
  dataVersion: z.string().min(1),
  asOf: day,
  availableAt: instant,
  sourceRetrievedAt: instant,
};
const frozen = z.object({ ...identity, raw: rawPacket });
export type FrozenDisclosure = z.infer<typeof frozen>;

function rowDay(value: unknown) {
  return String(value).replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
}

export function checkedDisclosure(
  packet: FrozenDisclosure | undefined,
  trigger: AutomaticTrigger,
  rows: FrameworkSnapshot[],
) {
  const signal = trigger.signal;
  const ref =
    signal.kind === "dragonListing"
      ? { ...signal.sourceRef, asOf: signal.tradeDate, observationId: trigger.sourceObservationId }
      : rows.find((r) => r.frameworkId === "dragon-tiger");
  if (!ref && !packet) return undefined;
  if (!ref || !packet) throw new Error("本轮信号选择与冻结龙虎榜原文不匹配。");
  const p = frozen.parse(packet);
  const { raw } = p;
  const days = raw.tradingDays;
  const listed = new Set(raw.disclosures.map((r) => rowDay(r.trade_date)));
  if (
    p.symbol !== signal.symbol ||
    p.symbol !== raw.symbol ||
    p.stateId !== ref.stateId ||
    p.dataVersion !== ref.dataVersion ||
    p.observationId !== ref.observationId ||
    p.asOf !== ref.asOf ||
    afterTrigger(p.availableAt, signal.knownAt) ||
    afterTrigger(p.sourceRetrievedAt, p.availableAt) ||
    (ref.sourceRetrievedAt &&
      (afterTrigger(ref.sourceRetrievedAt, p.sourceRetrievedAt) ||
        afterTrigger(p.sourceRetrievedAt, ref.sourceRetrievedAt))) ||
    raw.asOf < p.asOf ||
    !!raw.unverifiedDays?.length ||
    days.at(-1) !== p.asOf ||
    days.some((d, i) => i > 0 && d <= days[i - 1]!) ||
    [...raw.disclosures, ...raw.seats].some(
      (r) => r.ts_code !== raw.symbol || !days.includes(rowDay(r.trade_date)),
    ) ||
    raw.missingSeatDays.some((d) => !listed.has(d)) ||
    raw.seats.some(
      (r) => !listed.has(rowDay(r.trade_date)) || raw.missingSeatDays.includes(rowDay(r.trade_date)),
    )
  ) {
    throw new Error("龙虎榜原文超出本轮股票、版本、观察或资料可见时间。");
  }
  return p;
}

const page = z.object({
  ...identity,
  date: day,
  tradingDays: z.array(day),
  missingSeatDays: z.array(day),
  topListCount: z.int(),
  topInstCount: z.int(),
  disclosures: rawPacket.shape.disclosures,
  seats: rawPacket.shape.seats,
  nextOffset: z.int().nullable(),
});

export function frozenDisclosureTool(p: FrozenDisclosure) {
  return defineTool({
    name: "read_frozen_dragon_disclosures",
    kind: "data",
    parallelSafe: true,
    description:
      "读取本轮冻结的 TuShare 原始榜单与逐席位行，金额单位元。默认观察日，可选同一回执中的其他交易日。offset 分别应用于榜单、席位两张表。",
    input: z.strictObject({
      date: day.optional(),
      offset: z.int().nonnegative().optional(),
      limit: z.int().min(1).max(30).optional(),
    }),
    output: page,
    async run({ date = p.asOf, offset = 0, limit = 10 }) {
      const { raw, ...ref } = p;
      if (!raw.tradingDays.includes(date)) throw new Error("所选交易日在本轮留存的龙虎榜披露范围之外。");
      const disclosures = raw.disclosures.filter((r) => rowDay(r.trade_date) === date);
      const seats = raw.seats.filter((r) => rowDay(r.trade_date) === date);
      const end = offset + limit;
      return {
        payload: {
          ...ref,
          date,
          tradingDays: raw.tradingDays,
          missingSeatDays: raw.missingSeatDays,
          topListCount: disclosures.length,
          topInstCount: seats.length,
          disclosures: disclosures.slice(offset, end),
          seats: seats.slice(offset, end),
          nextOffset: end < Math.max(disclosures.length, seats.length) ? end : null,
        },
        summary: `${date} 冻结榜单 ${disclosures.length} 行、披露席位 ${seats.length} 行。`,
        provenance: { source: raw.source, subject: p.symbol, as_of: date, captured_at: p.sourceRetrievedAt },
      };
    },
  });
}

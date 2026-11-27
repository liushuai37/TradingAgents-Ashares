import { z } from "zod";
import { isCalendarDate } from "../contracts/dates.js";
import type { EvidenceScope } from "../tools/evidence-store.js";
import { BARS } from "../tools/price-history.js";
import { defineTool, ToolRefusalError } from "../tools/tool.js";
import { relativeCloses } from "../web/relative-closes.js";

const close = z.object({ date: z.string(), close: z.number() }).nullable();
export const PRICE_AUDIT = z.object({
  symbol: z.string(),
  cutoff: z.string(),
  observations: z.number().int(),
  missingCloses: z.number().int(),
  first: close,
  last: close,
  changePct: z.number().nullable(),
  priceBasis: z.string().nullable(),
  currency: z.string().nullable(),
  complete: z.boolean().nullable(),
  priceSource: z.string(),
  evidenceId: z.string(),
  methodEvidenceId: z.string(),
  methodId: z.string(),
  methodVersion: z.string(),
});
type Audit = z.infer<typeof PRICE_AUDIT>;
const methodDefinition = z.object({
  methodId: z.literal("price-evidence-review"),
  version: z.literal("1.0.0"),
});

function earlierRecord(scope: EvidenceScope | undefined, id: string, tool: string) {
  const record = scope?.get(id);
  if (!scope || record?.tool !== tool || record.run !== scope.run || record.step >= scope.step)
    throw new ToolRefusalError("请提供本次运行采集的日线及方法证据编号。");
  return record;
}

function inDateOrder(dates: string[], cutoff: string) {
  return dates.every(
    (date, i) => isCalendarDate(date) && date <= cutoff && (i === 0 || date > dates[i - 1]!),
  );
}

export function describeAudit(a: Audit) {
  const range =
    a.first && a.last
      ? `${a.first.date} 收盘 ${a.first.close} 至 ${a.last.date} 收盘 ${a.last.close}`
      : "没有有效收盘价";
  const change = a.changePct === null ? "无法计算" : `${a.changePct.toFixed(2)}%`;
  const coverage = a.complete === null ? "未经确认" : a.complete ? "完整" : "不完整";
  const [currency, basis] = [a.currency, a.priceBasis].map((value) => value?.trim() || "未知");
  return [
    `${a.symbol} 截至 ${a.cutoff}，行情来源 ${a.priceSource}，共 ${a.observations} 条日线、${a.missingCloses} 个收盘缺值。`,
    `${range}，区间变动 ${change}。计价 ${currency}，价格口径 ${basis}，交易日覆盖${coverage}。`,
  ].join("");
}
export function auditPriceSeries(symbol: string, cutoff: string) {
  return defineTool({
    name: "audit_price_series",
    description: "核验本次运行中行情和复核方法两项证据。按各自真实编号读取原始值。",
    kind: "compute",
    parallelSafe: true,
    input: z.strictObject({
      evidenceId: z.string().regex(/^e[1-9]\d*$/),
      methodEvidenceId: z.string().regex(/^e[1-9]\d*$/),
    }),
    output: PRICE_AUDIT,
    label: () => `${symbol} 日线证据复核`,
    async run({ evidenceId, methodEvidenceId }, { evidence }) {
      const raw = earlierRecord(evidence, evidenceId, "price_history");
      const method = earlierRecord(evidence, methodEvidenceId, "mcp_price_method");
      const definition = methodDefinition.parse(method.payload);
      const b = BARS.parse(raw.payload);
      if (
        b.symbol !== symbol ||
        !b.dates.length ||
        b.dates.length !== b.closes.length ||
        !inDateOrder(b.dates, cutoff)
      )
        throw new ToolRefusalError("日线证据标的、日期或收盘记录不满足复核条件。");
      const seq = b.dates.map((date, i) => ({ date, close: b.closes[i] ?? null }));
      const { base = null, last = null, change } = relativeCloses(seq);
      const payload: Audit = {
        symbol,
        cutoff,
        observations: seq.length,
        missingCloses: b.closes.filter((x) => x === null).length,
        first: base,
        last,
        changePct: base === last ? null : change,
        priceBasis: b.price_basis,
        currency: b.currency,
        complete: b.complete,
        priceSource: raw.provenance.source,
        evidenceId,
        methodEvidenceId,
        methodId: definition.methodId,
        methodVersion: definition.version,
      };
      return {
        payload,
        provenance: { source: "行情证据复核", subject: symbol, as_of: b.dates.at(-1)! },
        summary: describeAudit(payload),
      };
    },
    render(a) {
      return [
        describeAudit(a),
        `原始行情证据 ${a.evidenceId}；方法证据 ${a.methodEvidenceId}，版本 ${a.methodVersion}。`,
      ];
    },
  });
}

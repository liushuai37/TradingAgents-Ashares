import { isCalendarDate } from "../../src/contracts/dates";

export const distributionsApi = "/api/research/portfolio/distributions";
export type DistributionInput = {
  mode: "offline" | "tushare";
  symbol: string;
  recordDate: string;
  creditDate: string;
  cashAmount: string;
  bonusShares: number;
  reference: string;
};
export type Allocation = {
  strategy: string;
  recordShares: number;
  cashAmount: string;
  bonusShares: number;
  sessionId: string | null;
  creditSessionId: string | null;
  cycleId: string | null;
  creditCycleId: string | null;
};
export type DistributionPreview = DistributionInput & {
  totalRecordShares: number;
  allocations: Allocation[];
};
export type Distribution = DistributionPreview & { id: string; recordedAt: string };

const isMoney = (v: unknown): v is string => typeof v === "string" && /^\d+\.\d{2}$/.test(v);
const isShares = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const cents = (money: string) => BigInt(money.replace(".", ""));

export function isDistributionPreview(data: unknown): data is DistributionPreview {
  if (!data || typeof data !== "object") return false;
  const event = data as Partial<DistributionPreview>;
  if (
    (event.mode !== "offline" && event.mode !== "tushare") ||
    typeof event.symbol !== "string" ||
    !/^\d{6}\.(SH|SZ|BJ)$/.test(event.symbol) ||
    typeof event.recordDate !== "string" ||
    !isCalendarDate(event.recordDate) ||
    typeof event.creditDate !== "string" ||
    !isCalendarDate(event.creditDate) ||
    event.creditDate < event.recordDate ||
    !isMoney(event.cashAmount) ||
    !isShares(event.bonusShares) ||
    !isShares(event.totalRecordShares) ||
    typeof event.reference !== "string" ||
    !event.reference.trim() ||
    !Array.isArray(event.allocations) ||
    !event.allocations.length
  )
    return false;
  const strategies = new Set<string>();
  let entitled = 0,
    distributedShares = 0,
    distributedCash = 0n;
  for (const row of event.allocations) {
    if (
      !row ||
      typeof row.strategy !== "string" ||
      !row.strategy ||
      strategies.has(row.strategy) ||
      !isShares(row.recordShares) ||
      !row.recordShares ||
      !isShares(row.bonusShares) ||
      !isMoney(row.cashAmount)
    )
      return false;
    strategies.add(row.strategy);
    entitled += row.recordShares;
    distributedShares += row.bonusShares;
    distributedCash += cents(row.cashAmount);
  }
  return (
    entitled === event.totalRecordShares &&
    distributedShares === event.bonusShares &&
    distributedCash === cents(event.cashAmount) &&
    (distributedCash > 0n || distributedShares > 0)
  );
}

export function distributionInput(
  mode: DistributionInput["mode"],
  symbol: string,
  fields: FormData,
  today: string,
): DistributionInput {
  const value = (name: string) => String(fields.get(name) ?? "").trim();
  const recordDate = value("recordDate"),
    creditDate = value("creditDate");
  if (!/^\d{6}\.(?:SH|SZ|BJ)$/.test(symbol)) throw Error("请选择证券或填写完整股票代码。");
  if (
    !isCalendarDate(recordDate) ||
    !isCalendarDate(creditDate) ||
    recordDate > creditDate ||
    creditDate > today
  )
    throw Error("请核对登记日和到账日，到账日须在登记日至今天之间。");
  const cash = value("cashAmount");
  const shares = value("bonusShares");
  if (!/^\d+(?:\.\d{1,2})?$/.test(cash)) throw Error("请填写券商实际到账净额，金额最多两位小数。");
  if (!/^\d+$/.test(shares) || !Number.isSafeInteger(Number(shares)))
    throw Error("请填写实际到账的整数股数。");
  const [integer, fraction = ""] = cash.split(".");
  const cashAmount = `${BigInt(integer)}.${fraction.padEnd(2, "0")}`;
  const bonusShares = Number(shares);
  if (cashAmount === "0.00" && bonusShares === 0) throw Error("现金净额和送转股数至少一项应大于零。");
  const reference = value("reference");
  if (!reference) throw Error("请填写能核对本次到账的券商流水凭据。");
  return { mode, symbol, recordDate, creditDate, cashAmount, bonusShares, reference };
}

export function matchesDistribution(preview: DistributionPreview, input: DistributionInput) {
  return (
    isDistributionPreview(preview) &&
    preview.mode === input.mode &&
    preview.symbol === input.symbol &&
    preview.recordDate === input.recordDate &&
    preview.creditDate === input.creditDate &&
    preview.cashAmount === input.cashAmount &&
    preview.bonusShares === input.bonusShares &&
    preview.reference === input.reference
  );
}
export function distributionIntent(preview: DistributionPreview, previous?: { key: string; body: string }) {
  const { mode, symbol, recordDate, creditDate, cashAmount, bonusShares, reference, allocations } = preview;
  const body = JSON.stringify({
    mode,
    symbol,
    recordDate,
    creditDate,
    cashAmount,
    bonusShares,
    reference,
    expectedAllocations: allocations,
  });
  return previous?.body === body ? previous : { key: crypto.randomUUID(), body };
}

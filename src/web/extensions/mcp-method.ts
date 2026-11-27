import { z } from "zod";

// A revision is part of the method identity; an existing task must receive that revision.
export const priceMethod = {
  methodId: "price-evidence-review",
  version: "1.0.0",
  basis: "用同一行情快照中的收盘价格计算区间变化；标明是否复权、计价货币与有效观测范围。",
  checks: [
    "核对证券代码、数据来源与研究截止日。",
    "区分请求区间和首末有效收盘日；缺失收盘值不参与计算。",
    "按（期末有效收盘价 / 期初有效收盘价 − 1）×100 计算区间涨跌幅。",
    "若有效观测不足两个或基日收盘价为零，说明无法计算区间变化。",
    "引用本次行情与核验工具返回的证据编号。",
  ],
} as const;
export const priceMethodSchema = z.strictObject({
  methodId: z.literal(priceMethod.methodId),
  version: z.literal(priceMethod.version),
  basis: z.string().min(1),
  checks: z.array(z.string().min(1)).min(1),
});

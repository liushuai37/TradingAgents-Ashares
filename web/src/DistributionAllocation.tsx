import type { DistributionPreview } from "./distribution-data";
import { MethodTable } from "./MethodReadout";
import { sessionHref } from "./session-data";

export type Boundary = { asOf?: string; knownAt?: string };
export function DistributionAllocation({
  item,
  boundary,
}: {
  item: DistributionPreview;
  boundary?: Boundary;
}) {
  return (
    <MethodTable
      caption={`${item.symbol} 登记日持股与到账分摊`}
      headings={["策略", "登记日股数", "占比", "净现金（元）", "送转股数", "归属会话"]}
      rows={item.allocations.map((a) => [
        a.strategy,
        a.recordShares,
        (a.recordShares / item.totalRecordShares).toLocaleString("zh-CN", {
          style: "percent",
          maximumFractionDigits: 3,
        }),
        a.cashAmount,
        a.bonusShares,
        <>
          {a.sessionId && <a href={sessionHref({ session: a.sessionId, ...boundary })}>登记日持仓</a>}
          {a.bonusShares > 0 && a.creditSessionId && a.creditSessionId !== a.sessionId && (
            <>
              {" "}
              <a href={sessionHref({ session: a.creditSessionId, ...boundary })}>到账持仓</a>
            </>
          )}
          {!a.sessionId && !a.creditSessionId && "—"}
        </>,
      ])}
    />
  );
}

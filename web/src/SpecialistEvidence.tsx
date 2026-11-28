import { MARKET_METHOD } from "../../src/methods/market-observations";
import type { ExtensionSnapshot } from "../../src/web/evidence";
import { methodResult } from "./method-overlays";
import { MarketMethodReadout, MethodReadout } from "./MethodReadout";

export function SpecialistEvidence({
  item,
  onEvidence,
}: {
  item: ExtensionSnapshot;
  onEvidence?: (id: string) => void;
}) {
  const method = methodResult(item);
  if (method) return <MethodReadout result={method} onEvidence={onEvidence} />;
  if (item.tool === "evaluate_market_method") {
    const parsed = MARKET_METHOD.safeParse(item.payload);
    if (parsed.success) return <MarketMethodReadout result={parsed.data} onEvidence={onEvidence} />;
  }
  return null;
}

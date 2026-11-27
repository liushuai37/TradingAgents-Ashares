import type { MarketStudy } from "../../src/data/ashares/market";
import { BreadthView } from "./BreadthView";
import { RotationView } from "./RotationView";

export function MarketResult({ market }: { market: MarketStudy }) {
  return market.kind === "breadth" ? (
    <BreadthView result={market.data} />
  ) : (
    <RotationView result={market.data} />
  );
}

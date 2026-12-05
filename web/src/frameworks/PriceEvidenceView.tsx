import type { FrameworkViewProps } from "./framework-route";
import { DailyArchiveView } from "./DailyArchiveView";
import { ReadPriceObservation } from "./PriceObservation";

export default function PriceEvidenceView(props: FrameworkViewProps) {
  return (
    <DailyArchiveView {...props} subject="日线行情证据" action="查看日线证据" Detail={ReadPriceObservation} />
  );
}

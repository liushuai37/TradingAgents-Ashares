import { useCallback, useState } from "react";
import { DailyArchiveView } from "./DailyArchiveView";
import { StockArchiveSync } from "./StockArchiveSync";
import type { FrameworkViewProps } from "./framework-route";
import { ReadSectorObservation } from "./SectorObservation";

export default function SectorRotationView(props: FrameworkViewProps) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((r) => r + 1), []);
  return (
    <>
      <DailyArchiveView
        key={revision}
        {...props}
        subject="板块轮动观察"
        action="查看轮动"
        Detail={ReadSectorObservation}
      />
      {props.symbol && (
        <StockArchiveSync kind="rotation" key={props.symbol} symbol={props.symbol} onRefresh={refresh} />
      )}
    </>
  );
}

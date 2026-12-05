import { useCallback, useState } from "react";
import { DailyArchiveView } from "./DailyArchiveView";
import { StockArchiveSync } from "./StockArchiveSync";
import type { FrameworkViewProps } from "./framework-route";
import { ReadDragonObservation } from "./DragonObservation";
export { ArchiveProgress as DragonProgress } from "./StockArchiveSync";

export default function DragonView(props: FrameworkViewProps) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((r) => r + 1), []);
  return (
    <>
      <DailyArchiveView
        key={revision}
        {...props}
        subject="龙虎榜披露"
        action="查看披露"
        Detail={ReadDragonObservation}
      />
      {props.symbol && (
        <StockArchiveSync kind="dragon" key={props.symbol} symbol={props.symbol} onRefresh={refresh} />
      )}
    </>
  );
}

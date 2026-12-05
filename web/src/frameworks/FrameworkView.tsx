import { lazy, Suspense } from "react";
import type { FrameworkViewProps } from "./framework-route";

const frameworkViews = new Map([
  ["chanlun", lazy(() => import("./chanlun/ChanlunView"))],
  ["price-evidence", lazy(() => import("./PriceEvidenceView"))],
  ["turtle", lazy(() => import("./TurtleView"))],
  ["dragon-tiger", lazy(() => import("./DragonView"))],
  ["sector-rotation", lazy(() => import("./SectorRotationView"))],
]);

export function FrameworkView(props: FrameworkViewProps) {
  const View = frameworkViews.get(props.framework.viewId);
  return View ? (
    <Suspense fallback={<p role="status">正在加载框架视图…</p>}>
      <View key={props.symbol} {...props} />
    </Suspense>
  ) : (
    <p className="muted">当前控制台尚未注册此框架的专属视图。</p>
  );
}

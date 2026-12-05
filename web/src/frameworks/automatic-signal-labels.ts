export const signalLayers = ["fractals", "strokes", "segments", "centers", "moves", "strokeCenters", "strokeMoves"] as const;
export const signalOperations = ["confirmed", "revised"] as const;
export const turtleLayers = ["turtleEntry", "turtleAdd", "turtleExit"] as const;
export const dragonLayers = ["dragonListing"] as const;
export const sectorLayers = ["sectorTopEntry", "sectorTopExit"] as const;
export type SignalCondition = { kinds: string[]; operations: ("confirmed" | "revised")[] };
export const defaultCondition: SignalCondition = { kinds: [...signalLayers], operations: [...signalOperations] };
export const signalLabels: Record<string, string> = {
  fractals: "分型",
  strokes: "笔",
  segments: "线段",
  centers: "中枢",
  moves: "走势",
  strokeCenters: "笔级中枢",
  strokeMoves: "笔级走势",
  confirmed: "已确认",
  candidate: "候选",
  revised: "已修订",
  withdrawn: "已撤回",
  turtleEntry: "通道突破",
  turtleAdd: "加仓",
  turtleExit: "退出",
  dragonListing: "龙虎榜上榜披露",
  sectorTopEntry: "所属行业进入前五",
  sectorTopExit: "所属行业离开前五",
};

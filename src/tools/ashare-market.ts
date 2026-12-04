import { z } from "zod";
import { addDays } from "../contracts/dates.js";
import {
  MARKET,
  type MarketKind,
  type MarketStudy,
  marketObservation,
  queryMarket,
} from "../data/ashares/market.js";
import { referenceTo } from "./references.js";
import { defineTool, ToolRefusalError } from "./tool.js";
import { isoDate, roomIn, shownOf } from "./tool-text.js";

export const marketTitles = { breadth: "市场广度", rotation: "行业轮动" } as const;

type Task = { mode: "offline" | "tushare"; date: string; market?: MarketStudy };

export function marketTool(task: Task) {
  return defineTool({
    name: "ashare_market",
    description:
      "研究沪深北 A 股市场广度或申万一级行业轮动，返回实际覆盖、逐日统计和计算口径。固定市场快照用空参数。其他查询指定 kind，可选 from，截止日由任务固定。",
    kind: "data",
    parallelSafe: true,
    input: z.strictObject({
      kind: z.enum(["breadth", "rotation"]).optional(),
      from: isoDate.optional(),
    }),
    output: MARKET,
    label: (args, result) => marketTitles[result?.kind ?? task.market?.kind ?? args.kind ?? "breadth"],
    async run({ kind, from }, { signal }) {
      if (
        task.market &&
        ((kind && kind !== task.market.kind) || (from && from !== task.market.data.query.from))
      )
        throw new ToolRefusalError("请使用当前任务固定的市场快照条件。");
      const study =
        task.market ??
        (await queryMarket(
          kind ?? "breadth",
          {
            mode: task.mode,
            from: from ?? addDays(task.date, -4),
            asOf: task.date,
          },
          signal,
        ));
      return {
        payload: study,
        provenance: {
          source: study.data.source,
          subject: marketTitles[study.kind],
          as_of: study.data.query.asOf,
        },
        summary: marketObservation(study),
      };
    },
    render(study, { room, id }) {
      const { query, source, notes } = study.data;
      const header = [
        marketObservation(study),
        `${query.from} 至 ${query.asOf}，来源 ${source}。`,
        ...notes,
        study.kind === "breadth"
          ? "逐日统计（日期、上涨、下跌、平盘、上涨占比%、成交额亿元），由近及远，null 为缺失。"
          : "逐日排名（日期、前五行业、更换率%、排名相关系数、到期1日与5日涨跌幅%），由近及远，null 为缺失。",
      ];
      const rows =
        study.kind === "breadth"
          ? study.data.points.map(({ date, stats }) =>
              JSON.stringify([
                date,
                stats?.advancing,
                stats?.declining,
                stats?.unchanged,
                stats?.advancePct,
                stats?.amountYi,
              ]),
            )
          : study.data.days.map((day) =>
              JSON.stringify([
                day.date,
                day.top.map((i) => study.data.sectors[i]?.name),
                day.replacementPct,
                day.rankCorrelation,
                day.forward1Pct,
                day.forward5Pct,
              ]),
            );
      const path = study.kind === "breadth" ? "data.points" : "data.days";
      return [
        ...header,
        ...shownOf(rows.reverse(), roomIn(room, header), id ? referenceTo(id, path) : undefined),
      ];
    },
  });
}

export function requestedMarketKind(question: string): MarketKind | undefined {
  if (/行业轮动|板块轮动|板块排名|行业排名|行业热力|sector rotation/i.test(question)) return "rotation";
  if (/市场广度|上涨家数|下跌家数|涨跌家数|上涨占比|涨跌分布|market breadth/i.test(question))
    return "breadth";
  return undefined;
}

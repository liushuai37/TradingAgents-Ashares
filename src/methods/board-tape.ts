import { z } from "zod";
import { addDays } from "../contracts/dates.js";
import { queryTushareDataset } from "../data/ashares/datasets.js";
import { SAMPLE } from "../data/ashares/sample.js";
import { defineTool } from "../tools/tool.js";
import type { ResearchInput } from "../web/research.js";
import { BOARD_TAPE, type BoardTape } from "./market-observations.js";

export function boardTapeTool(task: ResearchInput) {
  return defineTool({
    name: "board_event_tape",
    kind: "data",
    parallelSafe: true,
    input: z.strictObject({}),
    output: BOARD_TAPE,
    description: "按研究标的和截止日读取日终涨跌停及炸板披露，留存回封、连板及开板字段。",
    async run(_args, { signal }) {
      const from = addDays(task.date, -6);
      let tape: BoardTape;
      if (task.mode === "offline") {
        if (task.symbol !== SAMPLE.symbol || !SAMPLE.bars.some((b) => b.date >= from && b.date <= task.date))
          throw Error("没有覆盖所选标的和日期的离线涨停样本。");
        tape = {
          source: "离线合成样本",
          symbol: task.symbol,
          from,
          asOf: task.date,
          events: [],
          truncated: false,
        };
      } else {
        if (from < "2020-01-01") throw Error("Tushare 涨停统计自 2020 年开始。");
        const table = await queryTushareDataset(
          { dataset: "limit_list_d", symbol: task.symbol, from, asOf: task.date, limit: 200 },
          { signal },
        );
        const events = table.rows.map((row) => {
          const record = Object.fromEntries(table.fields.map((key, i) => [key, row[i]]));
          const s = String(record.trade_date);
          return {
            date: s.slice(0, 4) + "-" + s.slice(4, 6) + "-" + s.slice(6),
            type: record.limit,
            close: record.close,
            opened: record.open_times,
            streak: record.limit_times,
            firstTime: record.first_time,
            lastTime: record.last_time,
          };
        });
        tape = BOARD_TAPE.parse({
          source: table.source,
          symbol: task.symbol,
          from,
          asOf: task.date,
          events,
          truncated: table.truncated,
        });
        if (new Set(tape.events.map((e) => e.date)).size !== tape.events.length)
          throw Error("同一标的交易日有重复榜单，无法核实状态。");
      }
      return {
        payload: tape,
        provenance: { source: tape.source, subject: task.symbol, as_of: task.date },
        summary: `${tape.source} · ${tape.events.length} 条日终榜单披露。`,
      };
    },
  });
}

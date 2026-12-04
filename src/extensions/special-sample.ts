import { addDays } from "../contracts/dates.js";
import { SAMPLE } from "../data/ashares/sample.js";
import type { DailyBar } from "../data/capabilities.js";

// Longer explicitly synthetic examples for research on several swings and disclosures.
// The final five sessions are the existing console fixture, verbatim.
function studyBars(): DailyBar[] {
  const prices = [
    98, 100, 103, 106, 110, 106, 103, 99, 95, 92, 95, 99, 104, 109, 112, 108, 105, 101, 97, 94, 97, 100, 104,
    107, 103,
  ];
  const bars: DailyBar[] = [];
  let day = "2026-10-12";
  for (const price of prices) {
    while ([0, 6].includes(new Date(day + "T00:00:00Z").getUTCDay())) day = addDays(day, 1);
    bars.push({
      date: day,
      open: price - 0.5,
      high: price + 1,
      low: price - 1,
      close: price,
      volume: 100000 + bars.length * 1000,
      revision: "final",
    });
    day = addDays(day, 1);
  }
  return [...bars, ...SAMPLE.bars];
}
export const methodSampleBars = studyBars();
const fixtureDays = ["2026-11-11", "2026-11-16", "2026-11-17"];
export function exampleDisclosure(symbol: string, day: string) {
  const listed = symbol === SAMPLE.symbol && fixtureDays.includes(day);
  const row = { ts_code: symbol, trade_date: day.replaceAll("-", ""), reason: "合成样本上榜原因" };
  return {
    disclosures: listed
      ? [{ ...row, l_buy: 1500000, l_sell: 900000, net_amount: 600000, amount: 5000000 }]
      : [],
    seats: listed
      ? [
          { ...row, exalter: "合成席位甲", side: "0", buy: 1000000, sell: 100000, net_buy: 900000 },
          { ...row, exalter: "合成席位乙", side: "1", buy: 500000, sell: 800000, net_buy: -300000 },
        ]
      : [],
  };
}

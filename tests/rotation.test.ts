import { expect, test } from "bun:test";
import { queryRotation, ROTATION, rotationObservation } from "../src/data/ashares/rotation";
import {
  calculateRotation,
  type RotationMarket,
  rotationDetails,
} from "../src/data/ashares/rotation-metrics";

const query = { mode: "offline" as const, from: "2026-11-16", asOf: "2026-11-24" };
const dates = [
  "2026-11-16",
  "2026-11-17",
  "2026-11-18",
  "2026-11-19",
  "2026-11-20",
  "2026-11-23",
  "2026-11-24",
];
function fixture(): RotationMarket {
  return {
    sectors: Array.from({ length: 6 }, (_, i) => ({ code: `8010${i}0.SI`, name: "行业" + i })),
    days: dates.map((date, i) => ({
      date,
      pct: i ? [1, 2, 3, 4, 5, 6] : [6, 5, 4, 3, 2, 1],
      close: Array(6).fill(100 + i),
      amount: [1, 2, 3, 4, 5, 5],
    })),
  };
}

test("rank rotation, equal-weight forward horizon, streak and turnover share can be recomputed from raw closes", () => {
  const r = calculateRotation(query, fixture());
  expect(r.days[0]!.top.map((i) => r.sectors[i]!.name)).toEqual([
    "行业0",
    "行业1",
    "行业2",
    "行业3",
    "行业4",
  ]);
  expect(r.days[1]!.replacementPct).toBe(20);
  expect(r.days[1]!.rankCorrelation).toBeCloseTo(-1);
  expect(r.days[0]!.dispersionPp).toBe(5);
  expect(r.days[0]!.forward1Pct).toBeCloseTo(1);
  expect(r.days[0]!.forward5Pct).toBeCloseTo(5);
  expect(r.days[2]!.forward5Pct).toBeNull();
  const rows = rotationDetails(r, 1);
  expect(rows[0]!.streak).toBe(1);
  expect(rows[1]!.streak).toBe(2);
  expect(rows[0]!.sharePct).toBe(25);
});

test("missing sessions break continuity, incomplete amounts and immature cohorts stay unavailable", () => {
  const m = fixture();
  m.days[1]!.pct[2] = null;
  m.days[1]!.amount[1] = null;
  m.days[5]!.close[3] = null;
  const r = calculateRotation(query, m);
  expect(r.days[1]!.top).toEqual([]);
  expect(r.days[2]!.replacementPct).toBeNull();
  expect(r.days[2]!.rankCorrelation).toBeNull();
  expect(r.days[0]!.forward5Pct).toBeNull();
  expect(rotationDetails(r, 1)[0]!.sharePct).toBeNull();
  expect(rotationDetails(r, 2)[0]!.streak).toBe(1);
});

test("ties use midranks for correlation and stable sector order to fill five positions", () => {
  const m = fixture();
  m.days[1]!.pct = [6, 6, 4, 3, 2, 2];
  m.days[2]!.pct = Array(6).fill(0);
  const r = calculateRotation(query, m);
  expect(r.days[1]!.rankCorrelation).toBeCloseTo(Math.sqrt(16.5 / 17.5));
  expect(r.days[1]!.top).toEqual([0, 1, 2, 3, 4]);
  expect(r.days[2]!.rankCorrelation).toBeNull();
});

test("offline evidence, dates and note language are bounded at the selected cutoff", async () => {
  const r = await queryRotation({ ...query, asOf: "2026-11-20" });
  expect(ROTATION.parse(r)).toEqual(r);
  expect(r.days.map((d) => d.date)).toEqual(dates.slice(0, 5));
  expect(r.days.map((d) => d.forward5Pct)).toEqual(Array(5).fill(null));
  expect(rotationObservation(r)).toContain("行业");
  expect(r.source).toContain("离线");
  await expect(queryRotation({ ...query, asOf: "2026-11-15" })).rejects.toThrow();
  await expect(queryRotation({ ...query, from: "2024-01-01" })).rejects.toThrow();
  await expect(queryRotation({ ...query, from: "2025-12-15", asOf: "2025-12-16" })).rejects.toThrow();
});

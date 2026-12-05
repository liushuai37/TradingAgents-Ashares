import { expect, test } from "bun:test";
import { stockCockpitHref, stockScope } from "../src/cockpit/stock-route";
import { sameInstant } from "../src/cockpit/stock-route";

test("switching stock and returning preserve the account, calendar day, instant and immutable archive", () => {
  const id = "a".repeat(64);
  const cutoff = "2026-12-02T14:01:02.000001+08:00";
  const start =
    "#" +
    new URLSearchParams({
      view: "monitor",
      mode: "offline",
      asOf: "2026-12-02",
      snapshot: id,
      knownAt: cutoff,
    });
  const target = stockCockpitHref(stockScope(start, "2026-12-06"), "000858.SZ");
  const scope = stockScope(target, "2026-12-06");
  expect(scope).toMatchObject({
    mode: "offline",
    asOf: "2026-12-02",
    snapshot: id,
    knownAt: cutoff,
    bounded: true,
  });
  expect(stockCockpitHref(scope)).not.toContain("symbol=");
  expect(stockScope(stockCockpitHref(scope), "2026-12-06")).toEqual(scope);
});
test("supplemental links cannot be used as live pages or pair an older clock with a frozen account", () => {
  const path = "#view=monitor&mode=offline&asOf=2026-12-02&symbol=601398.SH&sourceSnapshot=" + "a".repeat(64);
  for (const query of ["", "&knownAt=2026-12-02T15:00:00Z", "&knownAt=2026-12-01T15:00:00Z"]) {
    expect(stockScope(path + query, "2026-12-06")).toMatchObject({ bounded: true });
    expect(stockScope(path + query, "2026-12-06").error).toBeTruthy();
  }
  expect(stockScope(path + "&knownAt=2026-12-03T10:00:00Z", "2026-12-06").error).toBe("");
  expect(sameInstant("2026-12-02T09:00:01.000001Z", "2026-12-02T17:00:01.000001+08:00")).toBe(true);
  expect(sameInstant("2026-12-02T09:00:01.000001Z", "2026-12-02T09:00:01.000002Z")).toBe(false);
});
test("historical days default to Shanghai end of day and invalid dates never become live stock views", () => {
  expect(stockScope("#view=monitor&asOf=2026-12-02", "2026-12-06").knownAt).toBe(
    "2026-12-02T23:59:59.999999+08:00",
  );
  expect(stockScope("#view=monitor", "2026-12-06").bounded).toBe(false);
  for (const bad of ["asOf=2026-02-31", "asOf=2026-12-08", "knownAt=invalid", "snapshot=corrupt", "mode=abc"])
    expect(stockScope("#view=monitor&" + bad, "2026-12-06").error).toBeTruthy();
});

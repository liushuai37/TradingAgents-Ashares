import { isCalendarDate } from "../../../src/contracts/dates";
import { shanghaiToday } from "../dataset-query";
import { manualSymbol } from "../instrument-search";

export type RecoveryLink = { day: string; state?: string; through?: string };
export function minuteHref(symbol: string, selection: RecoveryLink) {
  const fields = new URLSearchParams({
    view: "monitor",
    symbol,
    minuteDate: selection.day,
    minuteView: "recovery",
  });
  if (selection.state) fields.set("minuteState", selection.state);
  if (selection.through) fields.set("minuteThrough", selection.through);
  return "#" + fields;
}
export function parseRecovery(
  hash: string,
  symbol: string,
  today = shanghaiToday(),
): RecoveryLink | undefined {
  const q = new URLSearchParams(hash.replace(/^#/, ""));
  const candidate = manualSymbol("stock", q.get("symbol") ?? "");
  const day = q.get("minuteDate") ?? "",
    state = q.get("minuteState") ?? "",
    through = q.get("minuteThrough") ?? "";
  if (
    !candidate ||
    candidate !== symbol ||
    q.get("view") !== "monitor" ||
    q.get("minuteView") !== "recovery" ||
    !isCalendarDate(day) ||
    day > today ||
    (state && !/^[a-f0-9]{64}$/.test(state))
  )
    return;
  if (
    through &&
    (!/^\d{2}:[0-5]\d$/.test(through) ||
      !((through >= "09:31" && through <= "11:30") || (through >= "13:01" && through <= "15:00")))
  )
    return;
  return { day, ...(state ? { state } : {}), ...(through ? { through } : {}) };
}

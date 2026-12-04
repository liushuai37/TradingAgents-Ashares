import { calendarExchange } from "../../src/data/ashares/exchanges";
import { instrumentCodes } from "../../src/data/ashares/symbols";

type Scope = keyof typeof instrumentCodes | "market";
const selections = new Map<Scope, string>();

function valid(scope: Scope, value: string) {
  return scope === "market" ? calendarExchange(value) === value : instrumentCodes[scope].test(value);
}

/** Keep each kind independent, including when switching between research and data in the same tab. */
export function lastSymbol(scope: Scope) {
  try {
    const saved = sessionStorage.getItem(`tushare.instrument.${scope}`);
    if (saved && valid(scope, saved)) return saved;
  } catch {
    /* Storage may be disabled in private browsing. */
  }
  return selections.get(scope);
}

export function rememberSymbol(scope: Scope, value: string) {
  if (!valid(scope, value)) return;
  selections.set(scope, value);
  try {
    sessionStorage.setItem(`tushare.instrument.${scope}`, value);
  } catch {
    /* Keep the in-memory selection for this tab. */
  }
}

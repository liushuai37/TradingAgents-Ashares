export const CALENDAR_EXCHANGES = { SSE: "上交所", SZSE: "深交所" } as const;

/** The calendar API historically accepted a stock listing to identify its venue. */
export function calendarExchange(input?: string): keyof typeof CALENDAR_EXCHANGES | undefined {
  const value = input?.trim().toUpperCase();
  if (!value || value === "SSE" || /^T?\d{6}\.SH$/.test(value)) return "SSE";
  if (value === "SZSE" || /^\d{6}\.SZ$/.test(value)) return "SZSE";
}

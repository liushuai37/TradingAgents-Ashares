import { useId, useState } from "react";
import type { Cell, DatasetResult } from "../../src/data/ashares/datasets";

function dayState(date: string, sessions: Map<string, Cell>, result: DatasetResult) {
  if (date < result.from || date > result.asOf) return "区间外";
  const flag = sessions.get(date);
  if (flag === 1 || flag === "1") return "开市";
  if (flag === 0 || flag === "0") return "休市";
  return "未返回";
}

export function TradingCalendar({ result }: { result: DatasetResult }) {
  const [selected, setSelected] = useState("");
  const id = useId();
  const sessions = new Map<string, Cell>();
  const dayColumn = result.fields.indexOf("cal_date");
  const openColumn = result.fields.indexOf("is_open");
  for (const row of result.rows) {
    const raw = row[dayColumn];
    if (typeof raw === "string" && /^\d{8}$/.test(raw)) {
      const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`;
      sessions.set(date, row[openColumn] ?? null);
    }
  }
  const months = [...new Set(Array.from(sessions.keys(), (date) => date.slice(0, 7)))].sort().reverse();
  const month = months.includes(selected) ? selected : months[0];
  if (!month) return null;
  const first = new Date(`${month}-01T00:00:00Z`);
  const offset = (first.getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const weeks = Array.from({ length: Math.ceil((offset + days) / 7) }, (_, i) => i);
  const weekdays = ["一", "二", "三", "四", "五", "六", "日"];
  return (
    <section className="dataset-reading dataset-calendar">
      <h3>开休市日历</h3>
      <label htmlFor={id}>月份</label>
      <select id={id} value={month} onChange={(e) => setSelected(e.target.value)}>
        {months.map((m) => (
          <option key={m}>{m}</option>
        ))}
      </select>
      <table>
        <caption>{month} 交易安排</caption>
        <thead>
          <tr>
            {weekdays.map((d) => (
              <th key={d} scope="col">
                周{d}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => (
            <tr key={week}>
              {weekdays.map((name, i) => {
                const day = 1 + week * 7 + i - offset;
                if (day < 1 || day > days) return <td key={name} />;
                const date = `${month}-${String(day).padStart(2, "0")}`;
                const status = dayState(date, sessions, result);
                return (
                  <td key={name} data-state={status} aria-label={`${date} ${status}`}>
                    <time dateTime={date}>{day}</time>
                    <small>{status}</small>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

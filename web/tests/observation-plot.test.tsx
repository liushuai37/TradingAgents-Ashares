import { expect, test } from "bun:test";
import { renderToStaticMarkup as render } from "react-dom/server";
import { ObservationPlot, knownAt } from "../src/frameworks/chanlun/ObservationPlot";

test("a stroke crossing the display window is clipped at its interpolated session prices", () => {
  const bars = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"].map((date) => ({
    date,
    low: "10",
    high: "30",
    close: "20",
  }));
  const stroke = {
    id: "s",
    start: bars[0].date,
    end: bars[4].date,
    status: "forming",
    start_price: "10",
    end_price: "30",
  };
  const html = render(
    <ObservationPlot
      asOf={bars[4].date}
      bars={bars}
      visible={bars.slice(1, 4)}
      layers={[{ key: "strokes", objects: [stroke] }]}
    />,
  );
  expect(html).toContain('data-object="s" x1="48" x2="780" y1="124" y2="52"');
});

test("each move appears on its own structural level without requiring invented endpoint prices", () => {
  const bars = ["2026-01-05", "2026-01-06"].map((date) => ({ date, low: "20", high: "20", close: "20" }));
  const move = {
    id: "observed",
    start: bars[0].date,
    end: bars[1].date,
    status: "forming",
    classification: "undetermined",
  };
  const html = render(
    <ObservationPlot
      asOf={bars[1].date}
      bars={bars}
      visible={bars}
      layers={[
        { key: "strokeMoves", objects: [move] },
        { key: "moves", objects: [{ ...move, id: "higher", level: 2 }] },
      ]}
    />,
  );
  expect(html).toContain("笔级走势 · 待定");
  expect(html).toContain("线段级 L2走势 · 待定");
  expect(html).toContain('y1="7" y2="7"');
  expect(html).toContain('y1="29" y2="29"');
  expect(knownAt({ ...move, observed_at: "2026-01-08" }, bars[1].date)).toBe(false);
});

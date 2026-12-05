// Optional browser regression. Run with Node.js, Playwright and Chromium or Edge.
// Test payloads below are synthetic, structured like the local viewer HTTP API.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright");

const days = ["2025-01-02", "2025-01-03", "2025-01-06", "2025-01-07"];
// Include more than 100 observations, the default maximum of an HTML range input.
const earlier = [];
for (const d = new Date("2024-07-01T00:00:00Z"); earlier.length < 105; d.setUTCDate(d.getUTCDate() + 1)) {
  if (d.getUTCDay() > 0 && d.getUTCDay() < 6) earlier.push(d.toISOString().slice(0, 10));
}
const allDays = [...earlier, ...days];
const score = { left: 1, right: 1, matched: 1, jaccard: 1, matching_tail_count: 1 };
const comparison = { common_start: days[1] };
for (const key of ["fractals", "strokes", "segments", "centers", "moves"]) comparison[key] = score;
const manifest = {
  days: allDays, t1_bar: days[3], comparisons: { "A-B": comparison }, experiments: {
    A: { raw_count: allDays.length, requested_start: earlier[0] }, B: { raw_count: 3, requested_start: days[1] },
  },
};

function payload(variant, cutoff) {
  const dates = allDays.filter(day => day <= cutoff && (variant === "A" || day >= days[1]));
  const bars = dates.map(date => ({
    date, open: 10, low: 8, high: 15, close: 11,
    raw_open: 5, raw_low: 4, raw_high: 7.5, raw_close: 5.5,
  }));
  const data = {
    bars, max_level: 0, stop_reason: "no_eligible_center", issues: [],
    merged: [], fractals: [], features: [], strokes: [], segments: [], centers: [], moves: [], relations: [],
  };
  if (cutoff !== days[3] || variant !== "A") return data;
  const base = { start: days[0], end: days[3], direction: "up", level: 0, status: "confirmed" };
  data.merged.push({ ...base, kind: "merged", id: "merged:fixture", low: 8, high: 15, children: days });
  data.segments.push({
    ...base, kind: "segment", id: "segment:fixture", start_price: 8, end_price: 15,
    children: ["merged:fixture"],
  });
  data.centers.push({
    ...base, kind: "center", id: "center:fixture", level: 1, zd: 10, zg: 12, dd: 8, gg: 15,
    children: ["segment:fixture"],
  });
  data.moves.push({
    ...base, kind: "move", id: "move:fixture", level: 1, status: "forming",
    classification: "up", children: ["center:fixture"],
  });
  const stroke = { ...base, kind: "stroke", id: "stroke:fixture", start_price: 9, end_price: 13 };
  data.strokes.push(stroke);
  data.stroke_structure = {
    centers: [{ ...data.centers[0], id: "center:stroke-fixture", level: 0, basis: "stroke",
      direction: "up", children: [stroke.id] }],
    moves: [{ ...data.moves[0], id: "move:stroke-fixture", level: 0, basis: "stroke",
      classification: "undetermined", children: ["center:stroke-fixture"] }],
    relations: []
  };
  return { ...data, max_level: 1, stop_reason: "move_completion_unverified" };
}

async function main() {
  const html = await fs.readFile(path.join(__dirname, "../market_research/viewer.html"), "utf8");
  const browser = await chromium.launch({
    headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1180, height: 800 } });
    const errors = [];
    const observations = [];
    page.on("pageerror", error => errors.push(error.message));
    if (process.argv[2]) {
      // A running local server and a real report exercise the complete HTTP path.
      const live = new URL(process.argv[2]);
      assert.equal(live.hostname, "127.0.0.1");
      const response = await page.request.get(new URL("api/experiment", live).href);
      assert.equal(response.ok(), true);
      const report = await response.json();
      await page.goto(live.href);
      await page.waitForFunction(date => document.getElementById("status").textContent.includes(date),
        report.t1_bar, { timeout: 90_000 });
      assert.match(await page.locator("#status").innerText(), new RegExp(report.experiments.A.raw_count + " 根"));
      const end = await page.locator("#to").inputValue();
      const start = await page.locator("#from").inputValue();
      await page.fill("#from", end);
      assert.match(await page.locator("#range").innerText(), /　1 根　/);
      await page.fill("#from", start);
      if (process.argv[3]) {
        const snapshot = await (await page.request.get(new URL("api/observation?variant=A", live).href)).json();
        let confirmed = snapshot.segments.filter(s => s.status === "confirmed");
        if (!confirmed.length) {
          const unresolvedEnd = snapshot.segments.at(-1)?.end || report.t1_bar;
          confirmed = snapshot.strokes.filter(s => s.status === "confirmed" && s.end <= unresolvedEnd);
        }
        assert.ok(confirmed.length, "a real confirmed structure is required for this figure");
        const last = confirmed.at(-1);
        const first = confirmed.at(-4) || confirmed[0];
        await page.fill("#from", first.start);
        await page.fill("#to", last.end);
        await page.selectOption("#object", last.id);
        await page.locator("#to").evaluate(input => input.blur());
        await page.setViewportSize({ width: 1440, height: 1000 });
        await page.locator("body").screenshot({ path: process.argv[3] });
        console.log("Rendered confirmed", last.kind, "interval", first.start, last.end);
      }
      await page.selectOption("#variant", "E");
      await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("E 组"));
      await page.selectOption("#mode", "replay");
      await page.locator("#prevDay").click();
      const day = report.days.at(-2);
      await page.waitForFunction(date => document.getElementById("status").textContent.includes(date),
        day, { timeout: 90_000 });
      if (report.days.length > 1) assert.equal(await page.locator("#dateOut").innerText(), day);
      assert.deepEqual(errors, []);
      console.log("Live HTTP, canvas, T0 selection and past T1 navigation passed:", report.symbol, report.t1_bar);
      return;
    }
    await page.route("http://127.0.0.1:8765/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html;charset=utf-8", body: html });
      if (url.pathname === "/api/experiment") return route.fulfill({ json: manifest });
      if (url.pathname === "/api/observation") {
        observations.push(url);
        return route.fulfill({ json: payload(url.searchParams.get("variant"), url.searchParams.get("day") || days[3]) });
      }
      return route.fulfill({ status: 404 });
    });
    await page.goto("http://127.0.0.1:8765/");
    await page.waitForFunction(n => document.getElementById("status").textContent.includes(n+" 根"), allDays.length);
    assert.equal(await page.locator("#day").inputValue(), String(allDays.length-1));
    await page.fill("#from", days[0]);
    assert.equal(await page.locator("#comparison tr").count(), 5);
    assert.equal(await page.locator("#count-strokeCenters").innerText(), "1");
    assert.equal(await page.locator("#count-strokeMoves").innerText(), "1");
    await page.selectOption("#level", "stroke");
    await page.fill("#from", days[1]);
    await page.fill("#to", days[2]);
    const plot = page.locator("#chart");
    const frameWithLayers = await plot.evaluate(canvas => canvas.toDataURL());
    await page.locator("#show-strokeCenters").uncheck();
    const frameWithMove = await plot.evaluate(canvas => canvas.toDataURL());
    assert.notEqual(frameWithMove, frameWithLayers, "clipped stroke center must paint inside the window");
    await page.locator("#show-strokeMoves").uncheck();
    assert.notEqual(await plot.evaluate(canvas => canvas.toDataURL()), frameWithMove, "clipped move must paint its time interval");
    await page.locator("#show-strokeCenters").check();
    await page.locator("#show-strokeMoves").check();
    await page.selectOption("#object", "move:stroke-fixture");
    await page.locator('#links button[title="center:stroke-fixture"]').click();
    await page.locator('#links button[title="stroke:fixture"]').click();
    assert.match(await page.locator("#facts").innerText(), /L0 笔/);
    await page.fill("#from", days[0]);
    await page.fill("#to", days[3]);
    await page.selectOption("#level", "1");
    const chart = await page.locator("#chart").boundingBox();
    await page.mouse.click(chart.x + chart.width / 2, chart.y + 10);
    assert.match(await page.locator("#facts").innerText(), /上涨候选/);
    await page.locator('#links button[title="center:fixture"]').click();
    assert.match(await page.locator("#facts").innerText(), /核心 \[10, 12\]/);
    await page.locator('#links button[title="segment:fixture"]').click();
    await page.locator('#links button[title="merged:fixture"]').click();
    await page.locator('#links button[title="2025-01-02"]').click();
    assert.match(await page.locator("#facts").innerText(), /原始 K 线/);
    await page.selectOption("#basis", "merged");
    await page.locator("#show-centers").uncheck();
    assert.equal(await page.locator('#object option[value="center:fixture"]').count(), 0);
    await page.fill("#from", days[1]);
    await page.fill("#to", days[2]);
    assert.match(await page.locator("#range").innerText(), /2025-01-03 — 2025-01-06　2 根/);
    assert.equal(observations.length, 1, "display range must not initiate a new computation");
    await page.selectOption("#basis", "raw");
    assert.equal(await page.locator("#show-moves").isDisabled(), true);
    await page.selectOption("#window", "all");
    await page.selectOption("#variant", "B");
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("B 组"));
    await page.selectOption("#mode", "replay");
    await page.locator("#prevDay").click();
    await page.waitForFunction(() => document.getElementById("status").textContent.includes("T1 2025-01-06"));
    assert.equal(observations.at(-1).searchParams.get("variant"), "A");
    assert.equal(await page.locator("#variant").inputValue(), "A");
    assert.equal(await page.locator("#level option").count(), 2);
    assert.ok((await page.locator("#range").innerText()).includes((allDays.length-1)+" 根"));
    assert.match(await page.locator("#common").innerText(), /2025-01-07（固定截止日）/);
    await page.selectOption("#mode", "final");
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("B 组"));
    assert.equal(await page.locator("#variant").inputValue(), "B");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    console.log("Viewer browser regression passed (synthetic fixture).");
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

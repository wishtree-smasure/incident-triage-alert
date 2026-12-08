/** Traffic over time: buckets, spike detection, chart geometry, and the page that shows them. */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compact, detectSpikes, niceMax, previewView, rangeKey, rankedApis, sparkline, spikesOf, statusBar, timeline, timelineView } from "../src/charts.js";
import type { ApiCall } from "../src/models.js";
import { makeApp, postSigned, type TestApp } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 7, 0, 0); // 7 Dec 2026 00:00 UTC, which is shown as 05:30 Indian time (IST)
const MIN = 60_000;
const call = (minute: number, over: Partial<ApiCall> = {}): ApiCall => ({ app: "shop", method: "GET", path: "/products", status: 200, duration_ms: 50, time: new Date(T0 + minute * MIN), ...over });
/** `perBucket[i]` calls in the i-th 5-minute bucket from 00:00, then one call in the bucket after (still filling up). */
function traffic(perBucket: number[], over: (bucket: number, k: number) => Partial<ApiCall> = () => ({})): ApiCall[] {
  const calls = perBucket.flatMap((n, b) => Array.from({ length: n }, (_, k) => call(b * 5 + (k % 5), over(b, k))));
  return [...calls, call(perBucket.length * 5)];
}

describe("buckets", () => {
  it("the range decides the bucket size; an unknown range is the default", () => {
    expect([rangeKey("1h"), rangeKey("24h"), rangeKey("nope"), rangeKey(undefined)]).toEqual(["1h", "24h", "6h", "6h"]);
  });

  it("calls, errors and response times per bucket, ending just before the bucket that is still filling up", () => {
    const calls = [call(2), call(3, { status: 500, duration_ms: 900 }), call(4, { status: 404 }), call(11), call(17)];
    const tl = timeline(calls, "6h", new Date(T0 + 18 * MIN))!;
    expect(tl.buckets).toHaveLength(72);
    expect(tl.end).toEqual(new Date(T0 + 15 * MIN)); // 00:17 is in the 00:15 bucket, which is not over
    expect(tl.start).toEqual(new Date(T0 + 15 * MIN - 6 * 3600_000));
    expect(tl.live).toBe(true);
    const [first, second] = tl.buckets.slice(-3);
    expect(first).toEqual({ start: new Date(T0), calls: 3, errors: 1, client_errors: 1, p95_ms: 900, avg_ms: 333 });
    expect(second).toMatchObject({ calls: 0, errors: 0, client_errors: 0, p95_ms: null, avg_ms: null });
    expect(tl.buckets.at(-1)).toMatchObject({ calls: 1, p95_ms: 50 });
  });

  it("old saved data is shown up to its own newest call, and marked as not live", () => {
    const tl = timeline([call(2), call(7)], "1h", new Date(T0 + 3 * 24 * 3600_000))!;
    expect(tl.live).toBe(false);
    expect(tl.end).toEqual(new Date(T0 + 7 * MIN));
    expect(tl.buckets.at(-5)!.calls).toBe(1);
  });

  it("a single call still shows up, and no calls is no timeline", () => {
    expect(timeline([call(2)], "6h")!.buckets.at(-1)!.calls).toBe(1);
    expect(timeline([], "6h")).toBeNull();
  });
});

describe("spikes", () => {
  const opts = { minValue: 10, minRise: 5 };

  it("a bucket at 2.5x the middle value of the 12 before it is a spike", () => {
    const values = [20, 22, 19, 21, 20, 23, 18, 20, 21, 60, 20, 19];
    expect(detectSpikes(values, opts)).toEqual([{ from: 9, to: 9, peak: 9, value: 60, usual: 20, ratio: 3 }]);
    expect(detectSpikes(values.map((v) => (v === 60 ? 49 : v)), opts)).toEqual([]); // 2.45x
  });

  it("neighbouring hot buckets are one spike, reported at its highest point", () => {
    const [s, ...rest] = detectSpikes([20, 20, 20, 20, 20, 20, 70, 90, 80, 20, 20], opts);
    expect(rest).toEqual([]);
    expect(s).toMatchObject({ from: 6, to: 8, peak: 7, value: 90, usual: 20, ratio: 4.5 });
  });

  it("a level that stays high becomes the new normal instead of an endless spike", () => {
    const values = [...Array(8).fill(20), ...Array(30).fill(80)];
    const spikes = detectSpikes(values, opts);
    expect(spikes).toHaveLength(1);
    expect(spikes[0].from).toBe(8);
    expect(spikes[0].to).toBeLessThan(8 + 7); // over once half of the 12 buckets before are at the new level
  });

  it("small numbers, too little history and gaps are not spikes", () => {
    expect(detectSpikes([1, 1, 1, 1, 1, 1, 1, 9, 1], opts)).toEqual([]); // 9x, but under 10 calls
    expect(detectSpikes([20, 20, 20, 90, 20], opts)).toEqual([]); // nothing to compare with yet
    expect(detectSpikes([20, 20, 20, 20, 20, 20, null, 90], opts)).toHaveLength(1); // a gap is skipped, not counted as 0
    expect(detectSpikes([0, 0, 0, 0, 0, 0, 0, 12], { minValue: 5, minRise: 5 })).toEqual([{ from: 7, to: 7, peak: 7, value: 12, usual: 0, ratio: null }]);
  });

  it("an application that has just started is not having a traffic spike", () => {
    const tl = timeline(traffic([40, 45, 42]), "6h")!; // 69 empty buckets, then the first calls ever
    expect(spikesOf(tl)).toEqual({ calls: [], errors: [], p95: [] });
  });

  it("traffic, server errors and response time are each checked", () => {
    const quiet = Array(12).fill(20);
    const calls = traffic([...quiet, 80, 20, 20, 20], (b, k) => (b === 14 ? { status: k < 12 ? 503 : 200 } : b === 15 ? { duration_ms: 4000 } : {}));
    const spikes = spikesOf(timeline(calls, "6h")!);
    const at = (s: { peak: number }) => s.peak - (72 - 16);
    expect(spikes.calls.map(at)).toEqual([12]);
    expect(spikes.errors.map(at)).toEqual([14]);
    expect(spikes.errors[0]).toMatchObject({ value: 12, usual: 0, ratio: null });
    expect(spikes.p95.map(at)).toEqual([15]);
    expect(spikes.p95[0]).toMatchObject({ value: 4000, usual: 50, ratio: 80 });
  });
});

describe("chart drawing", () => {
  it("axis maximums are round, with a whole number half way", () => {
    expect([0, 3, 5, 9, 17, 206, 1871, 4000].map(niceMax)).toEqual([4, 4, 6, 10, 20, 400, 2000, 4000]);
    expect([950, 9999, 12_000, 12_500, 1_500_000].map(compact)).toEqual(["950", "9,999", "12K", "12.5K", "1.5M"]);
  });

  const quiet = Array(12).fill(20);
  // Bucket 13 has 6 client errors (4xx); bucket 14 has 12 server errors (5xx) and 3 client errors.
  const mixed = (b: number, k: number): Partial<ApiCall> =>
    b === 13 ? { status: k < 6 ? 404 : 200 } : b === 14 ? { status: k < 12 ? 503 : k < 15 ? 400 : 200, duration_ms: k < 12 ? 150 : 50 } : {};
  const view = () => timelineView(traffic([...quiet, 80, 20, 20, 20], mixed), "6h", new Date(T0 + 81 * MIN))!;

  it("three charts on one time axis: calls as a line with a wash, errors as stacked bars, response time as two lines", () => {
    const v = view();
    expect(v.series.map((s) => [s.key, s.title, s.height])).toEqual([["calls", "API calls", 170], ["errors", "Errors", 112], ["p95", "Response time (ms)", 132]]);
    const [calls, errors, p95] = v.series;
    expect(calls.line).toMatch(/^M[\d.]+,[\d.]+L/);
    expect(calls.area!.endsWith("Z")).toBe(true);
    expect(calls.ticks.map((t) => t.label)).toEqual(["0", "40", "80"]);
    expect(calls.legend).toEqual([]); // one series: the title names it
    expect(errors.line).toBeNull();
    expect(errors.legend.map((l) => l.label)).toEqual(["Server errors (5xx)", "Client errors (4xx)"]);
    expect(errors.bars).toHaveLength(1); // only buckets with server errors get a red bar
    expect(errors.bars[0].d).toMatch(/^M[\d.]+,108V[\d.]+H[\d.]+V108Z$/); // from the baseline, square: client errors sit on top
    expect(errors.bars2).toHaveLength(2); // client errors: alone in one bucket, stacked on the server errors in the next
    for (const b of errors.bars2) expect(b.d).toContain("Q"); // the top of a stack is rounded
    const [alone, stacked] = errors.bars2.map((b) => Number(/^M[\d.]+,([\d.]+)V/.exec(b.d)![1]));
    expect(alone).toBe(108);
    expect(stacked).toBeLessThan(108 - 20); // starts above the server-error bar, with a gap
    const lone = timelineView(traffic([...quiet, 20], (b, k) => (b === 12 ? { status: k < 9 ? 500 : 200 } : {})), "6h")!.series[1];
    expect(lone.bars[0].d).toMatch(/^M[\d.]+,108V[\d.]+Q/); // server errors alone: rounded at the top
    expect(p95.area).toBeNull();
    expect(p95.legend.map((l) => l.label)).toEqual(["p95", "Average"]);
    expect(p95.line2).toMatch(/^M[\d.]+,[\d.]+L/); // the average, drawn under the p95 line
    expect(v.period).toBe("7 Dec 00:50 to 06:50"); // Indian time: 6 Dec 19:20 to 7 Dec 01:20 UTC
    expect(v.live).toBe(true);
    expect(v.ticks.map((t) => t.label)).toEqual(["01:00", "02:00", "03:00", "04:00", "05:00", "06:00"]); // round hours on the Indian clock
  });

  it("every spike gets a marker inside the plot; only the biggest of a chart is labelled", () => {
    const calls = traffic([...quiet, 80, ...quiet, 130, 20]);
    const chart = timelineView(calls, "6h")!.series[0];
    expect(chart.spikes.map((m) => m.label)).toEqual([null, "130"]);
    for (const m of chart.spikes) {
      expect(m.x).toBeGreaterThan(56);
      expect(m.x).toBeLessThan(1028);
      expect(m.y).toBeGreaterThanOrEqual(chart.top);
      expect(m.dl).toBeLessThanOrEqual(100);
    }
    expect(chart.n_spikes).toBe(2);
  });

  it("the hover readout and the tables carry every number the charts show", () => {
    const v = view();
    expect(v.points).toHaveLength(72);
    expect(v.points[72 - 16 + 12]).toEqual({ t: "7 Dec · 06:30–06:35 IST", c: 80, e: 0, x: 0, p: 50, a: 50, s: ["Traffic spike: 4.0× the usual 20"] });
    expect(v.points[72 - 16 + 14]).toMatchObject({ c: 20, e: 12, x: 3, p: 150, a: 110 });
    expect(v.points[72 - 16 + 14].s).toEqual(["Server error spike: up from none"]);
    expect(v.counts).toEqual({ calls: 1, errors: 1, p95: 0, total: 2 });
    expect(v.spikes).toEqual([
      { series: "errors", what: "Server errors", when: "7 Dec 06:40", value: "12 errors", usual: "0", ratio: "new", lasted: "5 min" },
      { series: "calls", what: "Traffic", when: "7 Dec 06:30", value: "80 calls", usual: "20", ratio: "4.0×", lasted: "5 min" },
    ]);
    expect(v.table).toHaveLength(72);
    expect(v.table[72 - 16 + 12]).toEqual({ time: "7 Dec 06:30", calls: 80, errors: 0, client_errors: 0, p95_ms: 50, avg_ms: 50 });
    expect(v.table[72 - 16 + 13]).toMatchObject({ errors: 0, client_errors: 6 });
  });

  it("response times of 10 s and more are drawn in seconds", () => {
    const slow = timelineView(traffic([...quiet, 20], (b) => (b === 12 ? { duration_ms: 214_676 } : {})), "6h")!.series[2];
    expect(slow.title).toBe("Response time (seconds)");
    expect(slow.ticks.map((t) => t.label)).toEqual(["0", "200", "400"]);
    expect(slow.spikes[0].label).toBe("215 s");
  });

  it("times are Indian time: the day changes at 18:30 UTC, and axis labels sit on round Indian hours", () => {
    const late = timelineView([call(18 * 60 + 20), call(18 * 60 + 40)], "1h", new Date(T0 + (18 * 60 + 42) * MIN))!; // 23:50 and 00:10 IST
    expect(late.period).toBe("7 Dec 23:10 to 8 Dec 00:10");
    expect(late.ticks.map((t) => t.label)).toEqual(["23:10", "23:20", "23:30", "23:40", "23:50", "00:00", "00:10"]);
    expect(late.points.at(-1)!.t).toBe("8 Dec · 00:09–00:10 IST");
    const day = timelineView([call(0), call(60)], "24h", new Date(T0 + 62 * MIN))!;
    expect(day.ticks.map((t) => t.label)).toEqual(["09:00", "12:00", "15:00", "18:00", "21:00", "00:00", "03:00", "06:00"]);
  });

  it("a bucket with no neighbours is drawn as a dot, since a line needs two points", () => {
    const calls = [call(0), call(1), call(22), call(40), call(41), call(46), call(51)];
    const p95 = timelineView(calls, "6h")!.series[2];
    expect(p95.points).toHaveLength(2); // 00:00 and 00:20 stand alone; 00:40-00:45 is a line
    expect(p95.line).toMatch(/^M[\d.]+,[\d.]+L[\d.]+,[\d.]+$/);
  });

  it("the sparkline is the same traffic, small, with its spikes", () => {
    const s = sparkline(traffic([...quiet, 80, 20, 20, 20]))!;
    expect([s.width, s.height, s.spikes, s.dots.length, s.peak]).toEqual([120, 30, 1, 1, 80]);
    expect(s.label).toBe("380 calls in the latest 6 hours of data, peak 80 per 5 minutes, 1 traffic spike");
    expect(sparkline([])).toBeNull();
  });

  it("the preview is the calls chart alone, with the few numbers to read first", () => {
    const p = previewView(traffic([...quiet, 80, 20, 20, 20], mixed), new Date(T0 + 81 * MIN))!;
    expect(p.series.map((s) => s.key)).toEqual(["calls"]);
    expect([p.calls, p.peak, p.spikes, p.errors]).toEqual([380, 80, 1, 12]);
    expect(p.error_rate).toBeCloseTo(12 / 380);
    expect(p.period).toBe("7 Dec 00:50 to 06:50");
    expect(p.points).toHaveLength(72);
    expect(p.points[72 - 16 + 12]).toEqual({ t: "7 Dec · 06:30–06:35 IST", c: 80, e: 0, s: ["Traffic spike: 4.0× the usual 20"] });
    expect(previewView([])).toBeNull();
  });
});

describe("status codes and API rankings", () => {
  it("one bar split by status group: widths follow the shares, with gaps, and fill the bar exactly", () => {
    const bar = statusBar({ "2xx": 630, "3xx": 0, "4xx": 60, "5xx": 310 })!;
    expect(bar.parts.map((p) => [p.key, p.cls, p.count, p.share])).toEqual([["2xx", "ok", 630, "63%"], ["4xx", "warn", 60, "6.0%"], ["5xx", "err", 310, "31%"]]);
    expect(bar.parts[0].x).toBe(0);
    expect(bar.parts[1].x).toBeCloseTo(bar.parts[0].w + 2, 0);
    const last = bar.parts.at(-1)!;
    expect(last.x + last.w).toBeCloseTo(bar.width, 0);
    expect(bar.parts.map((p) => p.text)).toEqual(["2xx 63%", "6.0%", "5xx 31%"]); // the narrow part only fits its share
    expect(bar.label).toBe("Status codes of 1,000 calls: 2xx success 63%, 4xx client error 6.0%, 5xx server error 31%");
  });

  it("a sliver stays visible but unlabelled, and no calls is no bar", () => {
    const bar = statusBar({ "2xx": 99_999, "5xx": 1 })!;
    expect(bar.parts[1]).toMatchObject({ key: "5xx", share: "<0.1%", w: 3, text: null });
    expect(bar.parts[0].share).toBe("100%");
    expect(statusBar({ "2xx": 0 })).toBeNull();
  });

  it("the busiest, the slowest and the most failing APIs, longest bar first", () => {
    const api = (path: string, calls: number, p95_ms: number, error_rate = 0) => ({ method: "GET", path, calls, share: calls / 1000, p95_ms, error_rate });
    const r = rankedApis([api("/a", 600, 80), api("/b", 300, 900, 0.5), api("/c", 97, 40, 0.01), api("/once", 3, 60_000)]);
    expect(r.busiest.map((x) => [x.name, x.value, x.w])).toEqual([["GET /a", "600", 100], ["GET /b", "300", 50], ["GET /c", "97", 16], ["GET /once", "3", 1]]);
    expect(r.slowest.map((x) => [x.name, x.value])).toEqual([["GET /b", "900 ms"], ["GET /a", "80 ms"], ["GET /c", "40 ms"]]); // 3 calls say too little
    expect(r.failing.map((x) => [x.name, x.value, x.w])).toEqual([["GET /b", "150", 100], ["GET /c", "1", 1]]);
    expect(r.failing[0].hint).toBe("GET /b: 150 server errors, 50% of its 300 calls");
    expect(rankedApis([api("/a", 10, 5)]).failing).toEqual([]);
  });
});

describe("the API analysis page", () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await makeApp();
    const quiet = Array(12).fill(20);
    const calls = traffic([...quiet, 80, 20, 20, 20]).map((c) => ({ ...c, time: c.time.toISOString() }));
    expect((await postSigned(app, "inhouse-app", { calls }, { endpoint: "requests" })).statusCode).toBe(202);
  });
  afterAll(() => app.close());

  it("one application: the charts, the spike list, the table twin and the range links", async () => {
    const page = (await app.inject("/?view=analysis&app=shop")).body;
    for (const text of ["Traffic over time", "API calls", "Server errors (5xx)", "Client errors (4xx)", "Response time (ms)", "Average", "Spikes, newest first", "Show as table"]) expect(page).toContain(text);
    expect(page).toContain("1 spike</strong> in the last 6 hours:");
    expect(page).toContain("1 in traffic, 0 in server errors, 0 in p95 response time.");
    expect(page).toContain('<td class="num">80 calls</td>');
    expect(page.match(/<g class="spike dl-\d+">/g)).toHaveLength(1);
    expect(page).toContain("▲ 80</text>");
    expect(page).toContain('href="/?view=analysis&amp;app=shop&amp;range=1h"');
    expect(page).toContain('class="active" aria-current="true">6 hours</a>');
    expect(page).toContain("no newer calls recorded"); // the test data is from a fixed date
    expect(page).toContain("data-points=\"[{&quot;t&quot;:"); // the numbers for the hover readout, escaped like any text
  });

  it("one application: how the calls were answered, and the APIs ranked", async () => {
    const page = (await app.inject("/?view=analysis&app=shop")).body;
    expect(page).toContain("How the calls were answered");
    expect(page).toContain('<svg class="status-bar"');
    expect(page.match(/<g class="seg seg-\w+ dl-\d+">/g)).toHaveLength(1); // every call was a 2xx
    for (const title of ["Busiest APIs (calls)", "Slowest APIs (p95)", "Most server errors (calls failed)"]) expect(page).toContain(title);
    expect(page).toContain('<code class="rank-name">GET /products</code>');
    expect(page).not.toMatch(/\sstyle="/); // sizes come from classes: the page's security policy allows no inline styles
  });

  it("the range is kept in links, and dropped when going back to the alerts", async () => {
    const page = (await app.inject("/?view=analysis&app=shop&range=24h")).body;
    expect(page).toContain('class="active" aria-current="true">24 hours</a>');
    expect(page).toContain("one point per 15 minutes");
    expect(page).toContain('href="/?view=analysis&amp;range=24h"'); // "All applications"
    expect(page).toContain('<a href="/?app=shop" data-view="alerts" class="">Alerts</a>');
    expect((await app.inject("/?view=analysis&app=shop&range=nope")).body).toContain('aria-current="true">6 hours</a>');
  });

  it("all applications: a sparkline with the number of traffic spikes", async () => {
    const page = (await app.inject("/?view=analysis")).body;
    expect(page).toContain('<svg class="spark" viewBox="0 0 120 30"');
    expect(page).toContain("1 traffic spike");
    expect(page.match(/class="spark-dot"/g)).toHaveLength(1);
  });

  it("all applications: the sparkline opens a bigger chart under its row, which links to the details", async () => {
    const page = (await app.inject("/?view=analysis")).body;
    // Without the script the sparkline is a plain link to the application's page.
    expect(page).toMatch(/<a class="spark-btn" href="\/\?view=analysis&amp;app=shop" aria-controls="peek-\d+"\s+data-peek="shop"/);
    expect(page).toMatch(/<tr class="peek-row" id="peek-\d+" data-peek-row="shop" hidden>/);
    expect(page).toContain("shop: API calls, latest 6 hours of data");
    expect(page).toMatch(/<a class="more-btn" href="\/\?view=analysis&amp;app=shop">More details/);
    for (const fact of ["<dt>API calls</dt><dd>380</dd>", "<dt>Busiest 5 minutes</dt><dd>80 calls</dd>", "<dt>Server errors</dt><dd>0 "]) expect(page).toContain(fact);
    const peek = page.slice(page.indexOf('<tr class="peek-row"'), page.indexOf("</tr>", page.indexOf('<tr class="peek-row"')));
    expect(peek.match(/<figure class="tl-series/g)).toHaveLength(1); // the calls chart only; the rest is on the details page
    expect(page).toContain('a[data-peek]'); // the script that opens it
  });

  it("updates in place: the page has the script and a no-script fallback; the part alone has no page around it", async () => {
    const page = (await app.inject("/?view=analysis&app=shop")).body;
    expect(page).toContain('<div id="analysis-region">');
    expect(page).toContain('<noscript><meta http-equiv="refresh" content="30"></noscript>');
    expect(page).toContain('params.set("partial", "1")');
    const part = (await app.inject("/?view=analysis&app=shop&partial=1")).body;
    expect(part).not.toContain("<html");
    expect(part).not.toContain("analysis-region");
    expect(part).toContain("Traffic over time");
  });
});

/**
 * Traffic over time for the API analysis tab: calls, server errors and p95 response time per
 * time bucket, the spikes in them, and the drawing instructions for the charts.
 *
 * The charts are plain SVG drawn by the server (the page's script only adds the hover readout),
 * so everything here is geometry in a fixed 1040-wide coordinate system that the browser scales.
 *
 * A spike is a bucket (or a run of buckets) at least SPIKE_RATIO times the usual level, where
 * "usual" is the median of the 12 buckets before it.
 */

import { percentile, SLOW_MS } from "./analysis.js";
import type { ApiCall } from "./models.js";
import { local, zone } from "./localtime.js";
import { comma, fixed, pad2 } from "./pyformat.js";

export const RANGES = {
  "1h": { label: "1 hour", bucket_min: 1, buckets: 60, tick_min: 10 },
  "6h": { label: "6 hours", bucket_min: 5, buckets: 72, tick_min: 60 },
  "24h": { label: "24 hours", bucket_min: 15, buckets: 96, tick_min: 180 },
} as const;
export type RangeKey = keyof typeof RANGES;
export const DEFAULT_RANGE: RangeKey = "6h";
export const rangeKey = (value: unknown): RangeKey => (typeof value === "string" && value in RANGES ? (value as RangeKey) : DEFAULT_RANGE);

// ---- spike thresholds
export const SPIKE_RATIO = 2.5;
export const SPIKE_WINDOW = 12; // "usual" = the median of this many buckets before
export const SPIKE_MIN_PRIOR = 6; // no verdict until there are this many buckets to compare with
const P95_MIN_CALLS = 5; // a p95 of fewer calls says little

// ---------------------------------------------------------------- buckets

export interface Bucket {
  start: Date;
  calls: number;
  errors: number; // 5xx
  client_errors: number; // 4xx
  p95_ms: number | null; // null: no calls
  avg_ms: number | null;
}

export interface Timeline {
  range: RangeKey;
  bucket_min: number;
  start: Date;
  end: Date;
  newest: Date;
  /** The newest call is recent: the chart is showing "now", not old saved data. */
  live: boolean;
  buckets: Bucket[];
}

export function timeline(calls: ApiCall[], range: RangeKey, now: Date = new Date(), withP95 = true): Timeline | null {
  if (!calls.length) return null;
  const { bucket_min, buckets: n } = RANGES[range];
  const step = bucket_min * 60_000;
  let newest = -Infinity;
  for (const c of calls) {
    const t = c.time.getTime();
    if (t > newest) newest = t;
  }

  const fill = (end: number) => {
    const start = end - n * step;
    const count = new Array<number>(n).fill(0);
    const errors = new Array<number>(n).fill(0);
    const clientErrors = new Array<number>(n).fill(0);
    const sum = new Array<number>(n).fill(0);
    const durations: number[][] = withP95 ? Array.from({ length: n }, () => []) : [];
    let total = 0;
    for (const c of calls) {
      const t = c.time.getTime();
      if (t < start || t >= end) continue;
      const i = Math.floor((t - start) / step);
      count[i]++;
      total++;
      if (c.status >= 500) errors[i]++;
      else if (c.status >= 400) clientErrors[i]++;
      sum[i] += c.duration_ms;
      if (withP95) durations[i].push(c.duration_ms);
    }
    return { start, end, count, errors, clientErrors, sum, durations, total };
  };

  // The bucket the newest call falls in is still filling up, so the chart ends just before it
  // (a half-full last bucket would look like a drop). Unless that leaves nothing to show.
  let filled = fill(Math.floor(newest / step) * step);
  if (!filled.total) filled = fill(filled.end + step);

  return {
    range,
    bucket_min,
    start: new Date(filled.start),
    end: new Date(filled.end),
    newest: new Date(newest),
    live: now.getTime() - newest < Math.max(2 * step, 5 * 60_000),
    buckets: filled.count.map((callCount, i) => ({
      start: new Date(filled.start + i * step),
      calls: callCount,
      errors: filled.errors[i],
      client_errors: filled.clientErrors[i],
      p95_ms: withP95 && callCount ? percentile(filled.durations[i].sort((a, b) => a - b), 0.95) : null,
      avg_ms: callCount ? Math.round(filled.sum[i] / callCount) : null,
    })),
  };
}

// ---------------------------------------------------------------- spikes

export interface Spike {
  from: number; // first bucket
  to: number; // last bucket
  peak: number; // the highest bucket
  value: number; // its value
  usual: number;
  /** value / usual; null when the usual level is 0 (the spike came from nothing). */
  ratio: number | null;
}

export interface SpikeOptions {
  /** The value must reach this... */
  minValue: number;
  /** ...and be this much above the usual level... */
  minRise: number;
  /** ...and this many times it. */
  ratio?: number;
  window?: number;
  minPrior?: number;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Runs of buckets well above the usual level, which is the median of the `window` buckets before
 * each one. A median shrugs off a short spike among those buckets, and follows a lasting change
 * of level within half a window, so a new normal stops counting as a spike. `null` values (no
 * data) are skipped.
 */
export function detectSpikes(values: (number | null)[], opts: SpikeOptions): Spike[] {
  const { minValue, minRise, ratio = SPIKE_RATIO, window = SPIKE_WINDOW, minPrior = SPIKE_MIN_PRIOR } = opts;
  const spikes: Spike[] = [];
  const seen: number[] = [];
  let open: Spike | null = null;
  const close = () => {
    if (open) spikes.push(open);
    open = null;
  };
  values.forEach((v, i) => {
    if (v === null) return close();
    const prior = seen.slice(-window);
    seen.push(v);
    const usual = prior.length >= minPrior ? median(prior) : null;
    if (usual === null || v < minValue || v - usual < minRise || v < ratio * usual) return close();
    const current = open as Spike | null;
    if (!current) open = { from: i, to: i, peak: i, value: v, usual, ratio: usual > 0 ? v / usual : null };
    else {
      current.to = i;
      if (v > current.value) {
        current.peak = i;
        current.value = v;
        current.usual = usual;
        current.ratio = usual > 0 ? v / usual : null;
      }
    }
  });
  close();
  return spikes;
}

export type SeriesKey = "calls" | "errors" | "p95";

/**
 * Buckets from before the application's first call in the range are "no data", not zero:
 * an application that has just started is not having a traffic spike.
 */
function sinceFirstCall(tl: Timeline, value: (b: Bucket) => number | null): (number | null)[] {
  const first = tl.buckets.findIndex((b) => b.calls > 0);
  return tl.buckets.map((b, i) => (first < 0 || i < first ? null : value(b)));
}

export function spikesOf(tl: Timeline): Record<SeriesKey, Spike[]> {
  return {
    calls: detectSpikes(sinceFirstCall(tl, (b) => b.calls), { minValue: 10, minRise: 5 }),
    errors: detectSpikes(sinceFirstCall(tl, (b) => b.errors), { minValue: 5, minRise: 5 }),
    p95: detectSpikes(tl.buckets.map((b) => (b.calls >= P95_MIN_CALLS ? b.p95_ms : null)), { minValue: SLOW_MS, minRise: 300 }),
  };
}

// ---------------------------------------------------------------- drawing

const WIDTH = 1040;
const X0 = 56; // room for the y-axis labels
const X1 = 1028;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const r1 = (n: number) => Math.round(n * 10) / 10;
// Clock times and dates are shown in the local zone (see localtime.ts).
const hhmm = (d: Date) => { const l = local(d); return `${pad2(l.getUTCHours())}:${pad2(l.getUTCMinutes())}`; };
const dayMonth = (d: Date) => { const l = local(d); return `${l.getUTCDate()} ${MONTHS[l.getUTCMonth()]}`; };

/** Axis numbers: in full below 10,000, compact (12K, 1.5M) from there. */
export function compact(n: number): string {
  if (n >= 1_000_000) return `${fixed(n / 1_000_000, n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 10_000) return `${fixed(n / 1000, n % 1000 ? 1 : 0)}K`;
  return comma(n);
}

/** A round axis maximum at or above `value`, whose half is a whole number too. */
export function niceMax(value: number): number {
  if (value <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(value));
  for (const m of [1, 2, 4, 5, 6, 8, 10]) {
    if (m * pow >= value && (m * pow) % 2 === 0) return m * pow;
  }
  return 10 * pow;
}

interface Marker {
  x: number;
  y: number;
  dl: number;
  /** Only the biggest spike of a chart is labelled; the rest are in the hover readout and the table. */
  label: string | null;
  anchor: "start" | "middle" | "end";
  label_x: number;
  label_y: number;
}

export interface SeriesChart {
  key: SeriesKey;
  title: string;
  height: number;
  top: number;
  bottom: number;
  ticks: { y: number; label: string }[];
  /** Line charts: the line, and (calls only) the wash under it. */
  line: string | null;
  area: string | null;
  /** Line charts: buckets with no neighbours on either side, which a line cannot show; drawn as small dots. */
  points: { x: number; y: number; dl: number }[];
  /** Bar charts: one path per bar, with a rounded top and a square foot. */
  bars: { d: string; dl: number }[];
  /** The second series, when the chart has one: client errors stacked on the server errors, the average under the p95. */
  bars2: { d: string; dl: number }[];
  line2: string | null;
  points2: { x: number; y: number; dl: number }[];
  /** Two series need a legend; one is named by the chart's title. */
  legend: { cls: string; label: string }[];
  spikes: Marker[];
  /** The newest point, drawn as a dot. */
  last: { x: number; y: number } | null;
  n_spikes: number;
}

interface SeriesDef {
  key: SeriesKey;
  title: string;
  height: number;
  unit: string;
  legend: { cls: string; label: string }[];
}
const SERIES: SeriesDef[] = [
  { key: "calls", title: "API calls", height: 170, unit: "", legend: [] },
  { key: "errors", title: "Errors", height: 112, unit: "", legend: [{ cls: "bar err", label: "Server errors (5xx)" }, { cls: "bar warn", label: "Client errors (4xx)" }] },
  { key: "p95", title: "Response time (ms)", height: 132, unit: " ms", legend: [{ cls: "line", label: "p95" }, { cls: "line s2", label: "Average" }] },
];
const TOP = 26; // room above the plot for a spike's label
const BOTTOM_GAP = 4;

/** The top of a bar: rounded where the data ends, square where it stands on something. */
function barPath(left: number, right: number, yTop: number, yBottom: number, rounded: boolean): string {
  const r = rounded ? Math.min(4, (right - left) / 2, yBottom - yTop) : 0;
  if (r <= 0) return `M${left},${yBottom}V${yTop}H${right}V${yBottom}Z`;
  return `M${left},${yBottom}V${r1(yTop + r)}Q${left},${yTop} ${r1(left + r)},${yTop}H${r1(right - r)}Q${right},${yTop} ${right},${r1(yTop + r)}V${yBottom}Z`;
}

/**
 * One chart. `second` is the chart's other series, if it has one: for errors the client errors,
 * stacked on the server errors; for response time the average, a second line on the same axis.
 */
function seriesChart(def: SeriesDef, values: (number | null)[], spikes: Spike[], second: (number | null)[] | null = null, scaled = false): SeriesChart {
  const highest = Math.max(0, ...values.map((v, i) => (def.key === "errors" ? (v ?? 0) + (second?.[i] ?? 0) : Math.max(v ?? 0, second?.[i] ?? 0))));
  // Response times of 10 seconds and more read better in seconds than as "200K ms".
  if (def.key === "p95" && !scaled && highest >= 10_000) {
    const seconds = (v: number | null) => (v === null ? null : Math.round(v / 100) / 10);
    return seriesChart(
      { ...def, title: "Response time (seconds)", unit: " s" },
      values.map(seconds),
      spikes.map((s) => ({ ...s, value: seconds(s.value)! })),
      second?.map(seconds) ?? null,
      true,
    );
  }
  const n = values.length;
  const step = (X1 - X0) / n;
  const top = TOP;
  const bottom = def.height - BOTTOM_GAP;
  const max = niceMax(highest);
  const x = (i: number) => r1(X0 + (i + 0.5) * step);
  const y = (v: number) => r1(bottom - (v / max) * (bottom - top));
  const dl = (i: number) => (n > 1 ? Math.round((100 * i) / (n - 1)) : 0);

  let line: string | null = null;
  let line2: string | null = null;
  let area: string | null = null;
  const bars: SeriesChart["bars"] = [];
  const bars2: SeriesChart["bars2"] = [];
  const points: SeriesChart["points"] = [];
  const points2: SeriesChart["points2"] = [];
  if (def.key === "errors") {
    const w = Math.max(2, Math.min(24, step - 2));
    values.forEach((v, i) => {
      const lower = v ?? 0;
      const upper = second?.[i] ?? 0;
      if (!lower && !upper) return;
      const left = r1(x(i) - w / 2);
      const right = r1(left + w);
      if (lower) bars.push({ d: barPath(left, right, y(lower), bottom, !upper), dl: dl(i) });
      if (upper) {
        // Stacked on the server errors, with a 2px gap of the surface between the two.
        const foot = lower ? r1(y(lower) - 2) : bottom;
        bars2.push({ d: barPath(left, right, Math.min(y(lower + upper), r1(foot - 1)), foot, true), dl: dl(i) });
      }
    });
  } else {
    // One sub-path per unbroken run of buckets; a bucket on its own becomes a dot.
    const path = (series: (number | null)[], dots: { x: number; y: number; dl: number }[]) => {
      const parts: string[] = [];
      let run: number[] = [];
      const flush = () => {
        if (run.length === 1) dots.push({ x: x(run[0]), y: y(series[run[0]]!), dl: dl(run[0]) });
        else if (run.length) parts.push(run.map((i, k) => `${k ? "L" : "M"}${x(i)},${y(series[i]!)}`).join(""));
        run = [];
      };
      series.forEach((v, i) => (v === null ? flush() : run.push(i)));
      flush();
      return parts.join("") || null;
    };
    line = path(values, points);
    if (second) line2 = path(second, points2);
    if (def.key === "calls" && line) area = `${line}L${x(n - 1)},${bottom}L${x(0)},${bottom}Z`;
  }

  const biggest = spikes.reduce<Spike | null>((best, s) => (!best || s.value > best.value ? s : best), null);
  const markers: Marker[] = spikes.map((s) => {
    const mx = x(s.peak);
    const my = y(Math.min(s.value, max));
    const anchor = mx > X1 - 60 ? "end" : mx < X0 + 60 ? "start" : "middle";
    return {
      x: mx,
      y: my,
      dl: dl(s.peak),
      label: s === biggest ? `${compact(scaled ? s.value : Math.round(s.value))}${def.unit}` : null,
      anchor,
      label_x: anchor === "end" ? mx + 5 : anchor === "start" ? mx - 5 : mx,
      label_y: r1(my - 10),
    };
  });

  let last: SeriesChart["last"] = null;
  if (def.key !== "errors") {
    for (let i = n - 1; i >= 0 && !last; i--) if (values[i] !== null) last = { x: x(i), y: y(values[i]!) };
  }

  return {
    key: def.key,
    title: def.title,
    height: def.height,
    top,
    bottom,
    ticks: [0, max / 2, max].map((v) => ({ y: y(v), label: compact(v) })),
    line,
    area,
    points,
    bars,
    bars2,
    line2,
    points2,
    legend: second ? def.legend : [],
    spikes: markers,
    last,
    n_spikes: spikes.length,
  };
}

export interface SpikeRow {
  series: SeriesKey;
  what: string;
  when: string; // "7 Dec 05:40" (local time)
  value: string;
  usual: string;
  ratio: string; // "2.9×" or "new"
  lasted: string;
}

const WHAT: Record<SeriesKey, string> = { calls: "Traffic", errors: "Server errors", p95: "Response time" };
const NOTE: Record<SeriesKey, string> = { calls: "Traffic spike", errors: "Server error spike", p95: "Response time spike" };

function spikeRows(tl: Timeline, spikes: Record<SeriesKey, Spike[]>): SpikeRow[] {
  const unit = (key: SeriesKey, v: number) => (key === "p95" ? `${comma(Math.round(v))} ms` : key === "calls" ? `${comma(v)} calls` : `${comma(v)} errors`);
  const rows: (SpikeRow & { at: number })[] = [];
  for (const key of ["calls", "errors", "p95"] as SeriesKey[]) {
    for (const s of spikes[key]) {
      const start = tl.buckets[s.from].start;
      rows.push({
        at: start.getTime(),
        series: key,
        what: WHAT[key],
        when: `${dayMonth(start)} ${hhmm(start)}`,
        value: unit(key, s.value),
        usual: key === "p95" ? `${comma(Math.round(s.usual))} ms` : comma(s.usual, Number.isInteger(s.usual) ? 0 : 1),
        ratio: s.ratio === null ? "new" : `${fixed(s.ratio, 1)}×`,
        lasted: `${(s.to - s.from + 1) * tl.bucket_min} min`,
      });
    }
  }
  return rows.sort((a, b) => b.at - a.at).map(({ at, ...row }) => row);
}

/** "6 Dec 23:55 to 7 Dec 05:55": the date is repeated only when the range crosses midnight. */
function periodOf(tl: Timeline): string {
  return `${dayMonth(tl.start)} ${hhmm(tl.start)} to ${dayMonth(tl.start) === dayMonth(tl.end) ? "" : `${dayMonth(tl.end)} `}${hhmm(tl.end)}`;
}

/** Time axis: a label at every round time on the local clock (every 10 minutes, hour or 3 hours). */
function axisTicks(tl: Timeline): { x: number; label: string; anchor: "start" | "middle" | "end" }[] {
  const tickMs = RANGES[tl.range].tick_min * 60_000;
  const span = tl.end.getTime() - tl.start.getTime();
  const ticks = [];
  const offset = zone.offsetMin * 60_000; // 05:30 ahead: a round local hour is a half hour in UTC
  for (let t = Math.ceil((tl.start.getTime() + offset) / tickMs) * tickMs - offset; t <= tl.end.getTime(); t += tickMs) {
    const tx = r1(X0 + ((t - tl.start.getTime()) / span) * (X1 - X0));
    ticks.push({ x: tx, label: hhmm(new Date(t)), anchor: tx < X0 + 16 ? ("start" as const) : tx > X1 - 16 ? ("end" as const) : ("middle" as const) });
  }
  return ticks;
}

/** Everything the "Traffic over time" card shows for one application and range. */
export function timelineView(calls: ApiCall[], range: RangeKey, now: Date = new Date()) {
  const tl = timeline(calls, range, now);
  if (!tl) return null;
  const spikes = spikesOf(tl);
  const n = tl.buckets.length;
  const step = (X1 - X0) / n;
  const bucketMs = tl.bucket_min * 60_000;
  const values: Record<SeriesKey, (number | null)[]> = {
    calls: tl.buckets.map((b) => b.calls),
    errors: tl.buckets.map((b) => b.errors),
    p95: tl.buckets.map((b) => (b.p95_ms === null ? null : Math.round(b.p95_ms))),
  };

  // Hover readout: what happened in each bucket, including a spike it belongs to.
  const notes: string[][] = Array.from({ length: n }, () => []);
  for (const key of ["calls", "errors", "p95"] as SeriesKey[]) {
    for (const s of spikes[key]) {
      const text = `${NOTE[key]}: ${s.ratio === null ? "up from none" : `${fixed(s.ratio, 1)}× the usual ${key === "p95" ? `${comma(Math.round(s.usual))} ms` : comma(s.usual, Number.isInteger(s.usual) ? 0 : 1)}`}`;
      for (let i = s.from; i <= s.to; i++) notes[i].push(text);
    }
  }
  const second: Record<SeriesKey, (number | null)[] | null> = {
    calls: null,
    errors: tl.buckets.map((b) => b.client_errors),
    p95: tl.buckets.map((b) => b.avg_ms),
  };
  const points = tl.buckets.map((b, i) => ({
    t: `${dayMonth(b.start)} · ${hhmm(b.start)}–${hhmm(new Date(b.start.getTime() + bucketMs))} ${zone.label}`,
    c: b.calls,
    e: b.errors,
    x: b.client_errors,
    p: values.p95[i],
    a: second.p95![i],
    s: notes[i],
  }));

  const rows = spikeRows(tl, spikes);
  return {
    range,
    range_label: RANGES[range].label,
    bucket_min: tl.bucket_min,
    start: tl.start,
    end: tl.end,
    period: periodOf(tl),
    newest: tl.newest,
    live: tl.live,
    width: WIDTH,
    x0: X0,
    x1: X1,
    step: r1(step),
    ticks: axisTicks(tl),
    series: SERIES.map((def) => seriesChart(def, values[def.key], spikes[def.key], second[def.key])),
    points,
    spikes: rows,
    counts: { calls: spikes.calls.length, errors: spikes.errors.length, p95: spikes.p95.length, total: rows.length },
    table: tl.buckets.map((b, i) => ({ time: `${dayMonth(b.start)} ${hhmm(b.start)}`, calls: b.calls, errors: b.errors, client_errors: b.client_errors, p95_ms: values.p95[i], avg_ms: second.p95![i] })),
  };
}
export type TimelineView = NonNullable<ReturnType<typeof timelineView>>;

// ---------------------------------------------------------------- preview (the applications table, opened)

/**
 * What opens under an application's row when its small trend line is clicked: the same traffic,
 * bigger, with the few numbers that matter first. The full picture is one click further.
 */
export function previewView(calls: ApiCall[], now: Date = new Date()) {
  const tl = timeline(calls, DEFAULT_RANGE, now, false);
  if (!tl) return null;
  const spikes = spikesOf(tl).calls;
  const values = tl.buckets.map((b) => b.calls);
  const bucketMs = tl.bucket_min * 60_000;
  const notes: string[][] = values.map(() => []);
  for (const s of spikes) {
    const text = `${NOTE.calls}: ${s.ratio === null ? "up from none" : `${fixed(s.ratio, 1)}× the usual ${comma(s.usual, Number.isInteger(s.usual) ? 0 : 1)}`}`;
    for (let i = s.from; i <= s.to; i++) notes[i].push(text);
  }
  const total = values.reduce((a, b) => a + b, 0);
  const errors = tl.buckets.reduce((a, b) => a + b.errors, 0);
  return {
    range_label: RANGES[DEFAULT_RANGE].label,
    bucket_min: tl.bucket_min,
    period: periodOf(tl),
    live: tl.live,
    width: WIDTH,
    x0: X0,
    x1: X1,
    step: r1((X1 - X0) / values.length),
    ticks: axisTicks(tl),
    series: [seriesChart(SERIES[0], values, spikes)],
    points: tl.buckets.map((b, i) => ({
      t: `${dayMonth(b.start)} · ${hhmm(b.start)}–${hhmm(new Date(b.start.getTime() + bucketMs))} ${zone.label}`,
      c: b.calls,
      e: b.errors,
      s: notes[i],
    })),
    // The few numbers shown first
    calls: total,
    peak: Math.max(0, ...values),
    spikes: spikes.length,
    errors,
    error_rate: total ? errors / total : 0,
  };
}

// ---------------------------------------------------------------- status codes (one bar, split into parts)

const STATUS_PARTS = [
  { key: "2xx", name: "Success", cls: "ok" },
  { key: "3xx", name: "Redirect", cls: "neutral" },
  { key: "4xx", name: "Client error", cls: "warn" },
  { key: "5xx", name: "Server error", cls: "err" },
];
const STATUS_H = 28;

/** The answers by status-code group as one segmented bar: each part's width is its share of the calls. */
export function statusBar(groups: Record<string, number>) {
  const total = STATUS_PARTS.reduce((n, p) => n + (groups[p.key] ?? 0), 0);
  if (!total) return null;
  const present = STATUS_PARTS.filter((p) => (groups[p.key] ?? 0) > 0);
  const gap = 2;
  const available = WIDTH - gap * (present.length - 1);
  // Proportional widths; a sliver is widened to stay visible, at the cost of the widest part.
  const widths = present.map((p) => Math.max(3, (available * groups[p.key]) / total));
  const widest = widths.indexOf(Math.max(...widths));
  widths[widest] -= widths.reduce((a, b) => a + b, 0) - available;
  let x = 0;
  const parts = present.map((p, i) => {
    const count = groups[p.key];
    const share = count / total;
    const label = share >= 0.995 ? "100%" : share < 0.001 ? "<0.1%" : `${fixed(share * 100, share < 0.1 ? 1 : 0)}%`;
    const part = {
      ...p,
      count,
      share: label,
      x: r1(x),
      w: r1(widths[i]),
      // Printed inside the part only where it fits with room to spare; the legend has every number.
      text: widths[i] >= (p.key.length + label.length + 1) * 7 + 20 ? `${p.key} ${label}` : widths[i] >= label.length * 7 + 16 ? label : null,
    };
    x += widths[i] + gap;
    return part;
  });
  return {
    width: WIDTH,
    height: STATUS_H,
    total,
    parts,
    label: `Status codes of ${comma(total)} calls: ${parts.map((p) => `${p.key} ${p.name.toLowerCase()} ${p.share}`).join(", ")}`,
  };
}

// ---------------------------------------------------------------- ranked APIs

interface RankedApi {
  method: string;
  path: string;
  calls: number;
  share: number;
  p95_ms: number;
  error_rate: number;
}
const RANK_ROWS = 6;

/** Three short rankings of an application's APIs: the busiest, the slowest and the ones failing most. */
export function rankedApis(apis: RankedApi[]) {
  const name = (a: RankedApi) => `${a.method} ${a.path}`;
  const rows = (items: RankedApi[], value: (a: RankedApi) => number, text: (a: RankedApi) => string, hint: (a: RankedApi) => string) => {
    const top = items.slice(0, RANK_ROWS);
    const max = Math.max(0, ...top.map(value));
    return top.map((a) => ({ name: name(a), value: text(a), hint: `${name(a)}: ${hint(a)}`, w: max ? Math.max(1, Math.round((100 * value(a)) / max)) : 0 }));
  };
  // One call says little about how slow an API is: rank those with at least 5 calls, if there are any.
  const measured = apis.filter((a) => a.calls >= 5);
  const failing = apis.filter((a) => a.error_rate > 0);
  const failed = (a: RankedApi) => Math.round(a.calls * a.error_rate);
  const pct = (share: number) => `${fixed(share * 100, share < 0.1 ? 1 : 0)}%`;
  return {
    busiest: rows([...apis].sort((a, b) => b.calls - a.calls), (a) => a.calls, (a) => comma(a.calls), (a) => `${comma(a.calls)} calls, ${pct(a.share)} of all calls`),
    slowest: rows([...(measured.length ? measured : apis)].sort((a, b) => b.p95_ms - a.p95_ms), (a) => a.p95_ms, (a) => `${comma(a.p95_ms)} ms`, (a) => `p95 ${comma(a.p95_ms)} ms over ${comma(a.calls)} calls`),
    failing: rows([...failing].sort((a, b) => failed(b) - failed(a)), failed, (a) => comma(failed(a)), (a) => `${comma(failed(a))} server errors, ${pct(a.error_rate)} of its ${comma(a.calls)} calls`),
  };
}

// ---------------------------------------------------------------- sparkline (the applications table)

const SPARK_W = 120;
const SPARK_H = 30;

/** Calls over the latest 6 hours of an application's data, small enough for a table cell, with its traffic spikes. */
export function sparkline(calls: ApiCall[], now: Date = new Date()) {
  const tl = timeline(calls, DEFAULT_RANGE, now, false);
  if (!tl) return null;
  const values = tl.buckets.map((b) => b.calls);
  const max = Math.max(1, ...values);
  const pad = 4;
  const x = (i: number) => r1(pad + (i * (SPARK_W - 2 * pad)) / (values.length - 1));
  const y = (v: number) => r1(SPARK_H - pad - (v / max) * (SPARK_H - 2 * pad));
  const spikes = spikesOf(tl).calls;
  return {
    width: SPARK_W,
    height: SPARK_H,
    line: values.map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`).join(""),
    dots: spikes.map((s) => ({ x: x(s.peak), y: y(s.value) })),
    spikes: spikes.length,
    peak: max,
    live: tl.live,
    label: `${comma(values.reduce((a, b) => a + b, 0))} calls in the latest 6 hours of data, peak ${comma(max)} per ${tl.bucket_min} minutes, ${spikes.length} traffic spike${spikes.length === 1 ? "" : "s"}`,
  };
}

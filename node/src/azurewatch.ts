/**
 * Azure watcher: polls Azure Monitor Logs, because nobody sends alerts from the public demo workspace.
 *
 * Every poll (AZURE_POLL_SEC, default 60 s):
 *   - new request logs (AppRequests) are added to the API-call store, so the Azure applications
 *     show up in the API analysis tab with real, live traffic
 *   - the last 5 minutes are compared with the hour before, per application, and a spike is raised
 *     as an alert on the "azure-demo" source:
 *       exception spike     one kind of exception at 2.5x its usual rate (or a new kind)
 *       failing requests    20%+ of requests failing (SEV2), 50%+ (SEV1, show stopper)
 *       response time spike p95 at least 2 s and twice the hour before
 *
 * A condition that keeps holding is raised again every 15 minutes; the app merges repeats into
 * the alert that is already open, so it shows as one alert with a growing count.
 */

import { sourcePath, type LogsClient, type Row } from "./connectors/azure.js";
import { NormalizedAlertSchema, type ApiCall, type NormalizedAlert } from "./models.js";
import { comma, fixed } from "./pyformat.js";
import type { Source } from "./registry.js";
import type { TrafficStore } from "./traffic.js";

// ---- thresholds
export const WINDOW_MIN = 5; // "now": the last 5 minutes...
export const LAG_MIN = 2; // ...ending 2 minutes ago, because logs take a minute or so to arrive
export const BASELINE_MIN = 60; // "usual": the hour before that
export const SPIKE_RATIO = 2.5;
export const MIN_EXCEPTIONS = 10; // fewer than this in 5 minutes is not a spike
export const NEW_EXCEPTIONS = 5; // a kind of exception not seen in the hour before
export const MIN_REQUESTS = 10; // failure rate and response time need this many requests
export const FAILING_MOST = 0.5;
export const FAILING_HIGH = 0.2;
export const SLOW_P95_MS = 2000;
export const SLOW_RATIO = 2;
export const REFIRE_MIN = 15;
export const RETRY_SEC = 10; // after a first failed check, try again this soon

const WINDOWS_IN_BASELINE = BASELINE_MIN / WINDOW_MIN;
const BATCH = 5000;

// ---------------------------------------------------------------- request logs -> API calls

const VERB = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b\s*(.*)$/;

function pathOf(url: unknown): string {
  try {
    return new URL(String(url)).pathname;
  } catch {
    return "";
  }
}

/**
 * One AppRequests row as an API call. The operation name ("GET Customers/Details") is the route,
 * so calls group by API. Operations that are not HTTP (a timer-triggered function) get the
 * method "RUN" and, having no HTTP status, count as 200 when they succeeded and 500 when not.
 */
export function toApiCall(row: Row): ApiCall | null {
  const app = String(row.AppRoleName ?? "").trim();
  const time = new Date(String(row.TimeGenerated));
  if (!app || Number.isNaN(time.getTime())) return null;
  const name = String(row.Name ?? "").trim();
  const m = VERB.exec(name);
  const route = ((m ? m[2] : name).trim() || pathOf(row.Url)).split("?", 1)[0];
  const code = Number(row.ResultCode);
  const status = Number.isInteger(code) && code >= 100 && code <= 599 ? code : row.Success ? 200 : 500;
  return {
    app,
    method: m ? m[1] : "RUN",
    path: `/${route.replace(/^\/+/, "")}`,
    status,
    duration_ms: Math.max(0, Number(row.DurationMs) || 0),
    time,
  };
}

const callKey = (c: ApiCall) => `${c.app}|${c.time.getTime()}|${c.method} ${c.path}|${c.status}|${c.duration_ms}`;

// ---------------------------------------------------------------- spikes -> alerts

const lastPart = (dotted: string) => dotted.slice(dotted.lastIndexOf(".") + 1);

/**
 * "Shop.Web.Storage.GetData" -> "Storage.GetData". A C# async method shows up as its compiler-made
 * state machine ("Loader.Function1+<Run>d__2.MoveNext"); that is turned back into "Function1.Run".
 */
export function shortMethod(method: string): string {
  if (!method || method === "Unknown") return "";
  const asyncMethod = /([\w`]+)\+<(\w+)>d__\d+\.MoveNext$/.exec(method);
  if (asyncMethod) return `${asyncMethod[1]}.${asyncMethod[2]}`;
  return method.split(".").slice(-2).join(".");
}

const times = (ratio: number) => `${fixed(ratio, 1)}x`;
const pct = (share: number) => `${Math.round(share * 100)}%`;

function alert(source: Source, firedAt: Date, fields: Partial<NormalizedAlert> & Pick<NormalizedAlert, "service" | "title">, raw: Row): NormalizedAlert {
  return NormalizedAlertSchema.parse({ source_id: source.id, source_type: source.type, fired_at: firedAt, raw, ...fields });
}

/** Rows: one per application and kind of exception, with `cur` (last 5 minutes) and `base` (the hour before). */
export function exceptionAlerts(rows: Row[], source: Source, firedAt: Date): NormalizedAlert[] {
  const alerts: NormalizedAlert[] = [];
  for (const r of rows) {
    const cur = Number(r.cur) || 0;
    const usual = (Number(r.base) || 0) / WINDOWS_IN_BASELINE;
    const isNew = usual === 0 && cur >= NEW_EXCEPTIONS;
    const isSpike = usual > 0 && cur >= MIN_EXCEPTIONS && cur >= SPIKE_RATIO * usual;
    if (!isNew && !isSpike) continue;

    const type = String(r.type || "Exception");
    const method = shortMethod(String(r.method ?? ""));
    const file = r.file && Number(r.line) > 0 ? sourcePath(String(r.file)) : "";
    const where = file ? `${file}:${r.line}` : "";
    const lines = [
      isNew
        ? `${comma(cur)} ${type} exceptions in the last ${WINDOW_MIN} minutes; none in the hour before.`
        : `${comma(cur)} ${type} exceptions in the last ${WINDOW_MIN} minutes: ${times(cur / usual)} the usual ${comma(usual, usual < 10 ? 1 : 0)} per ${WINDOW_MIN} minutes (average of the hour before).`,
      `Message: ${r.message}`,
      ...(r.method && r.method !== "Unknown" ? [`Raised in: ${r.method}${where ? ` (${where})` : ""}`] : []),
      ...(r.operation ? [`During: ${r.operation}`] : []),
    ];
    alerts.push(alert(source, firedAt, {
      service: String(r.AppRoleName),
      title: `${isNew ? "New exception" : "Exception spike"}: ${lastPart(type)}${method ? ` in ${method}` : ""}`,
      description: lines.join("\n"),
      severity_hint: "SEV2",
      resource: where || String(r.ProblemId ?? type),
      labels: {
        rule: isNew ? "new_exception" : "exception_spike",
        exception_type: type,
        error: `${type}: ${r.message}`.slice(0, 300),
        ...(r.operation ? { operation: String(r.operation) } : {}),
        // file / line / function: the alert page shows them as the exact place in the code.
        ...(file ? { file, line: String(r.line), language: file.endsWith(".java") ? "Java" : ".NET" } : {}),
        ...(file && method ? { function: method } : {}),
      },
    }, r));
  }
  return alerts;
}

/** Rows: one per application, with request counts, failures and p95 for the last 5 minutes (`cur_*`) and the hour before (`base_*`). */
export function requestAlerts(rows: Row[], source: Source, firedAt: Date): NormalizedAlert[] {
  const alerts: NormalizedAlert[] = [];
  for (const r of rows) {
    const cur = Number(r.cur) || 0;
    if (cur < MIN_REQUESTS) continue;
    const service = String(r.AppRoleName);
    const failed = Number(r.cur_failed) || 0;
    const rate = failed / cur;
    const base = Number(r.base) || 0;
    const baseRate = base ? (Number(r.base_failed) || 0) / base : null;
    if (rate >= FAILING_HIGH) {
      const most = rate >= FAILING_MOST;
      alerts.push(alert(source, firedAt, {
        service,
        title: most ? "Most requests are failing" : "High request failure rate",
        description: [
          `${pct(rate)} of requests failed in the last ${WINDOW_MIN} minutes (${comma(failed)} of ${comma(cur)}).`,
          baseRate === null ? "There were no requests in the hour before." : `In the hour before it was ${pct(baseRate)}.`,
          ...(r.top_failed ? [`Failing most: ${r.top_failed}`] : []),
        ].join("\n"),
        severity_hint: most ? "SEV1" : "SEV2",
        resource: null, // one alert per application, whichever operation fails most at the moment
        labels: {
          rule: "failure_rate",
          failed_pct: String(Math.round(rate * 100)),
          ...(baseRate === null ? {} : { usual_failed_pct: String(Math.round(baseRate * 100)) }),
          ...(r.top_failed ? { operation: String(r.top_failed) } : {}),
        },
      }, r));
    }
    const p95 = Number(r.cur_p95) || 0;
    const usualP95 = Number(r.base_p95) || 0;
    if (p95 >= SLOW_P95_MS && usualP95 > 0 && p95 >= SLOW_RATIO * usualP95) {
      alerts.push(alert(source, firedAt, {
        service,
        title: "Response time spike",
        description:
          `The slowest 5% of requests took ${comma(p95)} ms or more in the last ${WINDOW_MIN} minutes (p95): ` +
          `${times(p95 / usualP95)} the ${comma(usualP95)} ms of the hour before.`,
        severity_hint: "SEV3",
        resource: null,
        labels: { rule: "response_time_spike", p95_ms: String(Math.round(p95)), usual_p95_ms: String(Math.round(usualP95)) },
      }, r));
    }
  }
  return alerts;
}

const SINCE = `TimeGenerated > ago(${BASELINE_MIN + WINDOW_MIN + LAG_MIN}m) and TimeGenerated <= ago(${LAG_MIN}m) and isnotempty(AppRoleName)`;
const IS_CURRENT = `TimeGenerated > ago(${WINDOW_MIN + LAG_MIN}m)`;

export const EXCEPTIONS_QUERY = `AppExceptions
| where ${SINCE}
| extend Cur = ${IS_CURRENT}, Frame = todynamic(Details)[0].parsedStack[0]
| summarize cur = sumif(ItemCount, Cur), base = sumif(ItemCount, not(Cur)), type = take_any(ExceptionType), message = take_any(OuterMessage),
    method = take_any(Method), operation = take_any(OperationName), file = take_any(tostring(Frame.fileName)), line = take_any(toint(Frame.line))
  by AppRoleName, ProblemId
| where cur > 0`;

// top_failed: the operation with the most failed requests in the last 5 minutes.
export const REQUESTS_QUERY = `let Requests = AppRequests
| where ${SINCE}
| extend Cur = ${IS_CURRENT};
Requests
| summarize cur = sumif(ItemCount, Cur), cur_failed = sumif(ItemCount, Cur and Success == false), cur_p95 = percentile(iff(Cur, DurationMs, real(null)), 95),
    base = sumif(ItemCount, not(Cur)), base_failed = sumif(ItemCount, not(Cur) and Success == false), base_p95 = percentile(iff(Cur, real(null), DurationMs), 95)
  by AppRoleName
| join kind=leftouter (
    Requests
    | where Cur and Success == false
    | summarize Failed = sum(ItemCount) by AppRoleName, Name
    | summarize arg_max(Failed, Name) by AppRoleName
    | project AppRoleName, top_failed = Name
  ) on AppRoleName
| project-away AppRoleName1`;

// ---------------------------------------------------------------- the watcher

export interface WatcherDeps {
  client: LogsClient;
  source: Source;
  traffic: TrafficStore;
  /** Takes an alert in, the same way the webhook does (de-duplication, suggestion, AI investigation). */
  ingest: (source: Source, alert: NormalizedAlert) => Promise<unknown>;
  backfillHours: number;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface WatcherStatus {
  /** null until the first poll has finished. */
  ok: boolean | null;
  checked_at: Date | null;
  error: string;
  /** Failed checks in a row; 0 after a good one. */
  failures: number;
  /** The last check that worked: the data shown is complete up to here. */
  last_ok_at: Date | null;
  /** Seconds until the next try after a failed check. */
  retry_sec: number;
  /** Totals since the app started. */
  calls: number;
  alerts: number;
  /** The Azure applications seen so far. */
  apps: string[];
}

export class AzureWatcher {
  readonly status: WatcherStatus = { ok: null, checked_at: null, error: "", failures: 0, last_ok_at: null, retry_sec: 0, calls: 0, alerts: 0, apps: [] };
  /** Rows ingested by Azure after this moment are new to us (Azure's own timestamp, full precision). */
  private ingestedUpTo: string | null = null;
  private readonly lastRaised = new Map<string, number>();
  private readonly apps = new Set<string>();

  constructor(private readonly deps: WatcherDeps) {}

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  /** One round: new request logs, then spikes. Never throws; a failure is kept in `status`. */
  async pollOnce(): Promise<WatcherStatus> {
    try {
      this.status.calls += await this.pullRequests();
      this.status.alerts += await this.raiseAlerts();
      this.status.ok = true;
      this.status.error = "";
      this.status.failures = 0;
      this.status.last_ok_at = this.now();
    } catch (e) {
      this.status.ok = false;
      this.status.error = (e as Error).message;
      this.status.failures++;
      this.deps.log?.(`azure watcher: ${this.status.error}`);
    }
    this.status.checked_at = this.now();
    this.status.apps = [...this.apps].sort();
    return this.status;
  }

  private async pullRequests(): Promise<number> {
    const first = this.ingestedUpTo === null;
    const since = first
      ? `TimeGenerated > ago(${this.deps.backfillHours}h)`
      : `TimeGenerated > ago(1d) and ingestion_time() > datetime(${this.ingestedUpTo})`;
    const rows = await this.deps.client.query(`AppRequests
| where ${since}
| project TimeGenerated, AppRoleName, Name, Url, ResultCode, Success, DurationMs, Ingested = ingestion_time()
| order by TimeGenerated asc`);

    let newest = this.ingestedUpTo ? Date.parse(this.ingestedUpTo) : -Infinity;
    for (const r of rows) {
      const t = Date.parse(String(r.Ingested));
      if (t > newest) {
        newest = t;
        this.ingestedUpTo = String(r.Ingested);
      }
    }
    // Nothing yet (an empty workspace): next time, only ask for what arrives from now on.
    if (this.ingestedUpTo === null) this.ingestedUpTo = this.now().toISOString();

    let calls = rows.map(toApiCall).filter((c): c is ApiCall => c !== null);
    for (const c of calls) this.apps.add(c.app);
    if (first) {
      // After a restart the saved calls are still there: do not add the same requests twice.
      const from = this.now().getTime() - this.deps.backfillHours * 3600_000;
      const saved = new Set(this.deps.traffic.calls.filter((c) => c.time.getTime() >= from).map(callKey));
      calls = calls.filter((c) => !saved.has(callKey(c)));
    }
    for (let i = 0; i < calls.length; i += BATCH) await this.deps.traffic.add(calls.slice(i, i + BATCH));
    return calls.length;
  }

  private async raiseAlerts(): Promise<number> {
    const { client, source, ingest } = this.deps;
    const [exceptions, requests] = await Promise.all([client.query(EXCEPTIONS_QUERY), client.query(REQUESTS_QUERY)]);
    const now = this.now();
    const firedAt = new Date(now.getTime() - LAG_MIN * 60_000); // the end of the 5 minutes that were measured
    let raised = 0;
    for (const a of [...requestAlerts(requests, source, firedAt), ...exceptionAlerts(exceptions, source, firedAt)]) {
      this.apps.add(a.service);
      const key = `${a.service}|${a.title}|${a.resource ?? ""}`;
      const last = this.lastRaised.get(key);
      if (last !== undefined && now.getTime() - last < REFIRE_MIN * 60_000) continue; // still the same spike
      this.lastRaised.set(key, now.getTime());
      await ingest(source, a);
      raised++;
    }
    return raised;
  }

  /** Poll now and then every `everySec` seconds. Returns a function that stops it. */
  start(everySec: number): () => void {
    const every = Math.max(10, everySec);
    let busy = false;
    let soon: ReturnType<typeof setTimeout> | null = null;
    const round = async () => {
      if (busy) return; // a slow round (the first one loads a day of requests) is still running
      busy = true;
      try {
        const status = await this.pollOnce();
        // One missed check is usually a slow answer, not an outage: try again soon instead of a
        // whole interval later. If that fails too, go back to the normal pace.
        const early = status.failures === 1 && every > RETRY_SEC;
        status.retry_sec = status.ok ? 0 : early ? RETRY_SEC : every;
        if (early) soon = setTimeout(round, RETRY_SEC * 1000);
      } finally {
        busy = false;
      }
    };
    void round();
    const timer = setInterval(round, every * 1000);
    return () => {
      clearInterval(timer);
      if (soon) clearTimeout(soon);
    };
  }
}

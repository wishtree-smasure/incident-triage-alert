/**
 * Azure connector: answers the investigation's read-only lookups from Azure Monitor Logs
 * (a Log Analytics workspace with Application Insights tables), using KQL queries.
 *
 * By default it talks to Azure Monitor's public demo workspace (DEMO_WORKSPACE with the
 * documented key DEMO_KEY): live sample applications, no Azure account needed. A "service"
 * is an application's cloud role name (AppRoleName), e.g. "Fabrikam-App".
 *
 * The query API can only read, and every value that comes from outside (service names and
 * search words chosen by the LLM) is passed as an escaped KQL string, never pasted in as code.
 * Busy applications are sampled by Application Insights: one stored row can stand for many
 * events (ItemCount), so counts here add up ItemCount, like the Azure portal does.
 */

import type { Settings } from "../settings.js";
import type { AuditEvent, Change, Connector, ErrorGroup, LogLine, MetricPoint, Span, TimeRange } from "./base.js";

export type Row = Record<string, any>;

/** Runs one KQL query and returns its rows as objects. */
export interface LogsClient {
  query(kql: string): Promise<Row[]>;
}

export class AzureLogsError extends Error {
  name = "AzureLogsError";
}

export interface AzureLogsOptions {
  baseUrl: string;
  workspace: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The deepest "message" in Azure's nested error body: the one that says what is actually wrong. */
function errorMessage(body: string): string {
  try {
    let error = JSON.parse(body).error;
    let message = "";
    while (error && typeof error === "object") {
      if (typeof error.message === "string") message = error.message;
      error = error.innererror;
    }
    return message;
  } catch {
    return "";
  }
}

export class AzureLogsClient implements LogsClient {
  constructor(private readonly opts: AzureLogsOptions) {}

  async query(kql: string): Promise<Row[]> {
    const { baseUrl, workspace, apiKey, timeoutMs = 30_000 } = this.opts;
    const url = `${baseUrl.replace(/\/+$/, "")}/workspaces/${encodeURIComponent(workspace)}/query`;
    let status: number;
    let text: string;
    try {
      const res = await (this.opts.fetch ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKey },
        body: JSON.stringify({ query: kql }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      text = await res.text();
    } catch (e) {
      const err = e as Error & { cause?: { code?: string; message?: string } };
      const why = err.name === "TimeoutError" || err.name === "AbortError" ? `no answer in ${Math.round(timeoutMs / 1000)} s` : err.cause?.code ?? err.cause?.message ?? err.message;
      throw new AzureLogsError(`cannot reach Azure Monitor Logs (${new URL(url).host}): ${why}`);
    }
    if (status < 200 || status >= 300) {
      throw new AzureLogsError(`Azure Monitor Logs returned ${status}${errorMessage(text) ? `: ${errorMessage(text)}` : ""}`);
    }
    let table: { columns: { name: string }[]; rows: unknown[][] } | undefined;
    try {
      table = JSON.parse(text).tables?.[0];
    } catch {
      throw new AzureLogsError("Azure Monitor Logs sent an answer that is not JSON");
    }
    if (!table) return [];
    const names = table.columns.map((c) => c.name);
    return table.rows.map((row) => Object.fromEntries(names.map((name, i) => [name, row[i]])));
  }
}

/** The client for the workspace in the settings (the public demo workspace unless changed). */
export function azureLogsClient(settings: Pick<Settings, "azure_logs_url" | "azure_logs_workspace" | "azure_logs_api_key">): AzureLogsClient {
  return new AzureLogsClient({ baseUrl: settings.azure_logs_url, workspace: settings.azure_logs_workspace, apiKey: settings.azure_logs_api_key });
}

// ---------------------------------------------------------------- KQL helpers

/** A KQL string literal: quotes and backslashes escaped, control characters removed, length capped. */
export function kqlString(value: string): string {
  const clean = String(value).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").slice(0, 200);
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export const kqlTime = (d: Date) => `datetime(${d.toISOString()})`;

const iso = (value: unknown) => new Date(String(value)).toISOString();

/** "D:\a\1\s\Shop\Web\Storage.cs" -> "Shop/Web/Storage.cs": drop the build agent's folder. */
export function sourcePath(file: string): string {
  return file.replace(/^[A-Za-z]:\\a\\\d+\\s\\/, "").replace(/^\/home\/vsts\/work\/\d+\/s\//, "").replace(/\\/g, "/");
}

/** The same for build-agent paths inside a longer text (a log message with a stack frame). */
export function shortenPaths(text: string): string {
  return text
    .replace(/[A-Za-z]:\\a\\\d+\\s\\([^\s:()|]+)/g, (_all, rest: string) => rest.replace(/\\/g, "/"))
    .replace(/\/home\/vsts\/work\/\d+\/s\//g, "");
}

/** Bucket size in minutes, so a metric comes back as a couple of dozen points at most. */
export function metricStepMin(range: TimeRange): number {
  const minutes = (range.end.getTime() - range.start.getTime()) / 60_000;
  if (minutes <= 30) return 1;
  if (minutes <= 120) return 5;
  if (minutes <= 480) return 15;
  if (minutes <= 2880) return 60;
  return 360;
}

/** Metric name -> [table, KQL aggregation]. */
export const METRICS: Record<string, [string, string]> = {
  "requests.count": ["AppRequests", "sum(ItemCount)"],
  "requests.failed_pct": ["AppRequests", "round(100.0 * sumif(ItemCount, Success == false) / sum(ItemCount), 1)"],
  "requests.p95_ms": ["AppRequests", "round(percentile(DurationMs, 95))"],
  "requests.avg_ms": ["AppRequests", "round(avg(DurationMs))"],
  "exceptions.count": ["AppExceptions", "sum(ItemCount)"],
  "dependencies.failed_pct": ["AppDependencies", "round(100.0 * countif(Success == false) / count(), 1)"],
  "dependencies.p95_ms": ["AppDependencies", "round(percentile(DurationMs, 95))"],
};

export const NO_ACTIVITY_LOG =
  "The Azure Activity Log has no events in this workspace for the last 7 days, so it is most likely not exported here. " +
  "Audit events and recent changes are unavailable from this source: do not read this as 'nothing changed'.";

export class AzureConnector implements Connector {
  private activityLogChecked: boolean | null = null;

  constructor(private readonly logs: LogsClient) {}

  /** `<table> | where <time range and application>`; the application name matches in any letter case. */
  private from(table: string, service: string, range: TimeRange): string {
    return `${table} | where TimeGenerated between (${kqlTime(range.start)} .. ${kqlTime(range.end)}) and AppRoleName =~ ${kqlString(service)}`;
  }

  async queryLogs(service: string, query: string, range: TimeRange, limit: number): Promise<LogLine[]> {
    // Words in the query must all appear (case-insensitive); "*" or "" matches everything.
    const words = query.split(/\s+/).filter((w) => w && w !== "*").slice(0, 8);
    const match = words.length ? `| where ${words.map((w) => `Text contains ${kqlString(w)}`).join(" and ")}` : "";
    const rows = await this.logs.query(`union
  (${this.from("AppTraces", service, range)}
    | project TimeGenerated, Level = case(SeverityLevel >= 4, "CRITICAL", SeverityLevel == 3, "ERROR", SeverityLevel == 2, "WARNING", "INFO"), Message),
  (${this.from("AppExceptions", service, range)}
    | extend Frame = todynamic(Details)[0].parsedStack[0]
    | project TimeGenerated, Level = "ERROR", Message = strcat(ExceptionType, ": ", OuterMessage, " | at ", Method,
        iff(isnotempty(Frame.fileName), strcat(" (", Frame.fileName, ":line ", Frame.line, ")"), ""), " | during ", OperationName)),
  (${this.from("AppRequests", service, range)} and Success == false
    | project TimeGenerated, Level = "ERROR", Message = strcat("Request failed: ", Name, " -> ", ResultCode, " in ", toint(DurationMs), " ms"))
| extend Text = strcat(Level, " ", Message)
${match}
| order by TimeGenerated asc
| take ${limit}
| project TimeGenerated, Level, Message`);
    return rows.map((r) => ({ time: iso(r.TimeGenerated), service, level: String(r.Level), message: shortenPaths(String(r.Message)) }));
  }

  async topErrors(service: string, range: TimeRange, limit: number): Promise<ErrorGroup[]> {
    const rows = await this.logs.query(`${this.from("AppExceptions", service, range)}
| extend Frame = todynamic(Details)[0].parsedStack[0]
| summarize Events = sum(ItemCount), FirstSeen = min(TimeGenerated), LastSeen = max(TimeGenerated),
    Kind = take_any(ExceptionType), Message = take_any(OuterMessage), Method = take_any(Method),
    File = take_any(tostring(Frame.fileName)), Line = take_any(toint(Frame.line)), Operation = take_any(OperationName)
  by ProblemId
| order by Events desc
| take ${limit}`);
    return rows.map((r) => ({
      message: [
        `${r.Kind}: ${r.Message}`,
        `at ${r.Method}${r.File ? ` (${sourcePath(String(r.File))}:line ${r.Line})` : ""}`,
        ...(r.Operation ? [`during ${r.Operation}`] : []),
      ].join(" | "),
      count: Number(r.Events),
      first_seen: iso(r.FirstSeen),
      last_seen: iso(r.LastSeen),
    }));
  }

  async getMetrics(service: string, metric: string, range: TimeRange) {
    const available = Object.keys(METRICS);
    const definition = METRICS[metric];
    if (!definition) return { metric, points: [] as MetricPoint[], available };
    const [table, aggregation] = definition;
    const rows = await this.logs.query(`${this.from(table, service, range)}
| summarize Value = ${aggregation} by bin(TimeGenerated, ${metricStepMin(range)}m)
| order by TimeGenerated asc`);
    const points = rows.filter((r) => r.Value !== null).map((r) => ({ time: iso(r.TimeGenerated), value: Number(r.Value) }));
    return { metric, points, available };
  }

  async getTraces(service: string, range: TimeRange, status: "error" | "ok" | "any", limit: number): Promise<Span[]> {
    const success = status === "any" ? "" : ` and Success == ${status === "ok"}`;
    // Each request with the calls it made (database, storage, HTTP) and the exception it raised, joined by operation id.
    const rows = await this.logs.query(`${this.from("AppRequests", service, range)}${success}
| project TimeGenerated, Name, ResultCode, Success, DurationMs, OperationId
| order by TimeGenerated asc
| take ${limit}
| join kind=leftouter (
    ${this.from("AppDependencies", service, range)}
    | order by TimeGenerated asc
    | summarize Spans = strcat_array(make_list(strcat(DependencyType, " ", Target, " ", iff(Success, "ok", strcat("FAILED ", ResultCode)), " ", toint(DurationMs), "ms"), 6), " > ") by OperationId
  ) on OperationId
| join kind=leftouter (
    ${this.from("AppExceptions", service, range)}
    | summarize Error = take_any(strcat(ExceptionType, ": ", OuterMessage)) by OperationId
  ) on OperationId
| project TimeGenerated, Name, ResultCode, Success, DurationMs, Spans, Error
| order by TimeGenerated asc`);
    return rows.map((r) => ({
      time: iso(r.TimeGenerated),
      service,
      name: `${r.Name} -> ${r.ResultCode}`,
      status: r.Success ? "ok" : "error",
      duration_ms: Math.round(Number(r.DurationMs)),
      ...(r.Error ? { error: String(r.Error) } : {}),
      ...(r.Spans ? { spans: String(r.Spans) } : {}),
    }));
  }

  /** Activity Log rows about `target`. An empty Activity Log is reported as "unavailable", not as "no changes". */
  private async activity(target: string, range: TimeRange, extra = ""): Promise<Row[]> {
    const t = kqlString(target);
    const rows = await this.logs.query(`AzureActivity
| where TimeGenerated between (${kqlTime(range.start)} .. ${kqlTime(range.end)})
| where _ResourceId contains ${t} or ResourceGroup contains ${t} or Resource contains ${t}
${extra}
| project TimeGenerated, Caller, OperationNameValue, ActivityStatusValue, ResourceId = _ResourceId, ResourceGroup, Resource
| order by TimeGenerated asc
| take 50`);
    if (!rows.length) {
      if (this.activityLogChecked === null) {
        this.activityLogChecked = (await this.logs.query("AzureActivity | where TimeGenerated > ago(7d) | take 1")).length > 0;
      }
      if (!this.activityLogChecked) throw new AzureLogsError(NO_ACTIVITY_LOG);
    }
    return rows;
  }

  async getAuditEvents(target: string, range: TimeRange): Promise<AuditEvent[]> {
    return (await this.activity(target, range)).map((r) => ({
      time: iso(r.TimeGenerated),
      service: String(r.ResourceGroup ?? ""),
      actor: String(r.Caller ?? ""),
      action: String(r.OperationNameValue ?? ""),
      resource: String(r.ResourceId ?? r.Resource ?? ""),
      details: String(r.ActivityStatusValue ?? ""),
    }));
  }

  async getRecentChanges(service: string, hours: number, until: Date): Promise<Change[]> {
    const range = { start: new Date(until.getTime() - hours * 3600_000), end: until };
    // Operations that change something (deployments, configuration, restarts), not reads.
    const rows = await this.activity(service, range, '| where OperationNameValue endswith "/write" or OperationNameValue endswith "/action" or OperationNameValue endswith "/delete"');
    return rows.map((r) => ({
      time: iso(r.TimeGenerated),
      service,
      type: "azure_operation",
      description: `${r.OperationNameValue} on ${r.Resource || r.ResourceId} (${r.ActivityStatusValue})`,
      by: String(r.Caller ?? ""),
    }));
  }
}

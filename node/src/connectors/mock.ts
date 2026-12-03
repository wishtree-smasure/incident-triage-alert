/**
 * Mock connector: serves the scenario files in fixtures/scenarios/<scenario>/ (logs, metrics,
 * traces, audit, changes). Each record has "minutes" relative to when the alert fired, so the
 * data always lines up with the alert being investigated, whatever its date.
 */

import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "../settings.js";
import type { AuditEvent, Change, Connector, ErrorGroup, LogLine, MetricPoint, Span, TimeRange } from "./base.js";

type Rec = Record<string, any> & { minutes: number; service: string };

export const SCENARIOS_DIR = path.join(PROJECT_ROOT, "fixtures", "scenarios");

function load<T>(scenario: string, kind: string, fallback: T): T {
  const file = path.join(SCENARIOS_DIR, scenario, `${kind}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
}

export class MockConnector implements Connector {
  private readonly logs: Rec[];
  private readonly metrics: Record<string, Record<string, { minutes: number; value: number }[]>>;
  private readonly traces: Rec[];
  private readonly audit: Rec[];
  private readonly changes: Rec[];

  constructor(readonly scenario: string, private readonly anchor: Date) {
    if (!fs.existsSync(path.join(SCENARIOS_DIR, scenario))) throw new Error(`unknown mock scenario ${JSON.stringify(scenario)}`);
    this.logs = load(scenario, "logs", []);
    this.metrics = load(scenario, "metrics", {});
    this.traces = load(scenario, "traces", []);
    this.audit = load(scenario, "audit", []);
    this.changes = load(scenario, "changes", []);
  }

  private at(minutes: number): Date {
    return new Date(this.anchor.getTime() + minutes * 60_000);
  }
  private inRange(r: Rec | { minutes: number }, range: TimeRange): boolean {
    const t = this.at(r.minutes).getTime();
    return t >= range.start.getTime() && t <= range.end.getTime();
  }
  private time(r: { minutes: number }): string {
    return this.at(r.minutes).toISOString();
  }

  async queryLogs(service: string, query: string, range: TimeRange, limit: number): Promise<LogLine[]> {
    // Words in the query must all appear (case-insensitive); "*" or "" matches everything.
    const words = query.toLowerCase().split(/\s+/).filter((w) => w && w !== "*");
    return this.logs
      .filter((r) => r.service === service && this.inRange(r, range))
      .filter((r) => words.every((w) => `${r.level} ${r.message}`.toLowerCase().includes(w)))
      .sort((a, b) => a.minutes - b.minutes)
      .slice(0, limit)
      .map((r) => ({ time: this.time(r), service: r.service, level: r.level, message: r.message }));
  }

  async topErrors(service: string, range: TimeRange, limit: number): Promise<ErrorGroup[]> {
    const groups = new Map<string, ErrorGroup>();
    for (const r of this.logs.filter((x) => x.service === service && x.level === "ERROR" && this.inRange(x, range))) {
      // Group by the first line, with numbers and ids blanked, like an error tracker does.
      const key = String(r.message).split("\n")[0]
        .replace(/\S+@\S+\.\w+/g, "<email>")
        .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "<id>")
        .replace(/\d+/g, "N");
      const g = groups.get(key);
      const t = this.time(r);
      if (g) {
        g.count++;
        if (t < g.first_seen) g.first_seen = t;
        if (t > g.last_seen) g.last_seen = t;
      } else groups.set(key, { message: String(r.message).split("\n").slice(0, 2).join(" | "), count: 1, first_seen: t, last_seen: t });
    }
    return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, limit);
  }

  async getMetrics(service: string, metric: string, range: TimeRange) {
    const available = Object.keys(this.metrics[service] ?? {});
    const points: MetricPoint[] = (this.metrics[service]?.[metric] ?? [])
      .filter((p) => this.inRange(p, range))
      .map((p) => ({ time: this.time(p), value: p.value }));
    return { metric, points, available };
  }

  async getTraces(service: string, range: TimeRange, status: "error" | "ok" | "any", limit: number): Promise<Span[]> {
    return this.traces
      .filter((r) => r.service === service && this.inRange(r, range) && (status === "any" || r.status === status))
      .sort((a, b) => a.minutes - b.minutes)
      .slice(0, limit)
      .map(({ minutes, ...rest }) => ({ time: this.time({ minutes }), ...rest }) as Span);
  }

  async getAuditEvents(target: string, range: TimeRange): Promise<AuditEvent[]> {
    const t = target.toLowerCase();
    return this.audit
      .filter((r) => this.inRange(r, range))
      .filter((r) => r.service.toLowerCase() === t || String(r.resource).toLowerCase().includes(t) || t.includes(String(r.resource).toLowerCase()))
      .sort((a, b) => a.minutes - b.minutes)
      .map(({ minutes, ...rest }) => ({ time: this.time({ minutes }), ...rest }) as AuditEvent);
  }

  async getRecentChanges(service: string, hours: number, until: Date): Promise<Change[]> {
    const range = { start: new Date(until.getTime() - hours * 3600_000), end: until };
    return this.changes
      .filter((r) => r.service === service && this.inRange(r, range))
      .sort((a, b) => a.minutes - b.minutes)
      .map(({ minutes, ...rest }) => ({ time: this.time({ minutes }), ...rest }) as Change);
  }
}

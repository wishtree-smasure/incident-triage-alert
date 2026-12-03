/**
 * The read-only data an investigation can look at. A connector exposes read operations only:
 * there are no write methods in this interface, so the agent can never change anything.
 * Times are UTC Date objects; every method returns plain JSON-able records.
 */

export interface TimeRange {
  start: Date;
  end: Date;
}

export interface LogLine {
  time: string;
  service: string;
  level: string;
  message: string;
}
export interface ErrorGroup {
  message: string;
  count: number;
  first_seen: string;
  last_seen: string;
}
export interface MetricPoint {
  time: string;
  value: number;
}
export interface Span {
  time: string;
  service: string;
  name: string;
  status: string;
  duration_ms: number;
  error?: string;
  spans?: string;
}
export interface AuditEvent {
  time: string;
  service: string;
  actor: string;
  action: string;
  resource: string;
  details: string;
}
export interface Change {
  time: string;
  service: string;
  type: string;
  description: string;
  by: string;
}

export interface Connector {
  queryLogs(service: string, query: string, range: TimeRange, limit: number): Promise<LogLine[]>;
  topErrors(service: string, range: TimeRange, limit: number): Promise<ErrorGroup[]>;
  getMetrics(service: string, metric: string, range: TimeRange): Promise<{ metric: string; points: MetricPoint[]; available: string[] }>;
  getTraces(service: string, range: TimeRange, status: "error" | "ok" | "any", limit: number): Promise<Span[]>;
  getAuditEvents(target: string, range: TimeRange): Promise<AuditEvent[]>;
  getRecentChanges(service: string, hours: number, until: Date): Promise<Change[]>;
}

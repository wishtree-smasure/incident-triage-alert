/**
 * The investigation tools: six read-only data tools (FR5) plus submit_verdict (the final step).
 *
 * Every tool result is redacted and then truncated (max ~4,000 characters) before it reaches
 * the LLM. Tool definitions are strict (schema-valid arguments guaranteed); limits such as
 * limit <= 50 are enforced here, because strict schemas cannot express numeric bounds.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Connector, TimeRange } from "../connectors/base.js";
import { SEVERITIES, toUtcDate } from "../models.js";
import { redactDeep } from "../redact.js";

export const MAX_RESULT_CHARS = 4000;

const str = { type: "string" } as const;
const nullable = (schema: object, description: string) => ({ anyOf: [schema, { type: "null" }], description });
const time = (what: string) => nullable(str, `${what}, ISO-8601 UTC (e.g. 2026-11-19T09:30:00Z). null = default window around the alert.`);

function tool(name: string, description: string, properties: Record<string, object>): Anthropic.Beta.BetaTool {
  return {
    name,
    description,
    strict: true,
    input_schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  };
}

export const DATA_TOOLS: Anthropic.Beta.BetaTool[] = [
  tool("query_logs", "Search a service's log lines in a time window. All words in `query` must appear (case-insensitive); use \"*\" for every line. Returns at most 50 lines, oldest first.", {
    service: { ...str, description: "Service name, e.g. checkout-api" },
    query: { ...str, description: "Words to search for, or \"*\"" },
    start: time("Window start"),
    end: time("Window end"),
    limit: nullable({ type: "integer" }, "Max lines, up to 50 (default 50)"),
  }),
  tool("top_errors", "A service's ERROR log messages grouped by message, most frequent first, with counts and first/last seen.", {
    service: { ...str, description: "Service name" },
    start: time("Window start"),
    end: time("Window end"),
    limit: nullable({ type: "integer" }, "Max groups, up to 10 (default 10)"),
  }),
  tool("get_metrics", "Time series of one metric for a service. Call with an unknown metric name to get the list of available metrics.", {
    service: { ...str, description: "Service name" },
    metric: { ...str, description: "Metric name, e.g. http.5xx_rate_pct" },
    start: time("Window start"),
    end: time("Window end"),
  }),
  tool("get_traces", "Request traces (spans with duration, status and error) for a service.", {
    service: { ...str, description: "Service name" },
    start: time("Window start"),
    end: time("Window end"),
    status: nullable({ type: "string", enum: ["error", "ok", "any"] }, "Filter by status (default error)"),
    limit: nullable({ type: "integer" }, "Max traces, up to 10 (default 10)"),
  }),
  tool("get_audit_events", "Who changed what: Azure Activity Log, AWS CloudTrail or Datadog audit events for a resource or service.", {
    target: { ...str, description: "Service name, or a resource name / id" },
    start: time("Window start (default 24 hours before the alert)"),
    end: time("Window end"),
  }),
  tool("get_recent_changes", "Deploys, config changes and feature flags for a service in the hours before the alert.", {
    service: { ...str, description: "Service name" },
    hours: nullable({ type: "integer" }, "How many hours back from the alert, up to 24 (default 24)"),
  }),
];

export const SUBMIT_VERDICT: Anthropic.Beta.BetaTool = tool(
  "submit_verdict",
  "Submit the final verdict. Call it exactly once, as your last step. Every evidence item must cite the tool_call_id (tc_N) of the tool result that shows it.",
  {
    status: { type: "string", enum: ["concluded", "inconclusive"], description: "concluded: the evidence shows the root cause; inconclusive: it does not" },
    severity: { type: "string", enum: [...SEVERITIES], description: "SEV1 outage or security incident with wide user impact; SEV2 major feature broken; SEV3 degraded; SEV4 minor" },
    category: { type: "string", enum: ["deployment", "infrastructure", "database", "dependency", "security", "configuration", "unknown"] },
    summary: { ...str, description: "At most 2 sentences" },
    root_cause: { ...str, description: "The cause the evidence shows, or 'Insufficient evidence' " },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    evidence: {
      type: "array",
      description: "At least one item unless inconclusive",
      items: {
        type: "object",
        properties: {
          claim: { ...str, description: "What the tool result shows" },
          tool_call_id: { ...str, description: "The tc_N id of the tool result" },
          source_link: nullable(str, "Link to the source, if any"),
        },
        required: ["claim", "tool_call_id", "source_link"],
        additionalProperties: false,
      },
    },
    ruled_out: { type: "array", items: str, description: "Hypotheses the evidence rules out, and why" },
    blast_radius: {
      type: "object",
      properties: { services: { type: "array", items: str }, user_impact: str },
      required: ["services", "user_impact"],
      additionalProperties: false,
    },
    next_checks: { type: "array", items: str, description: "What a human should check or do next (read-only advice)" },
  },
);

export const ALL_TOOLS = [...DATA_TOOLS, SUBMIT_VERDICT];

// ---------------------------------------------------------------- input validation

const nullableTime = z.string().nullable();
const INPUTS = {
  query_logs: z.object({ service: z.string(), query: z.string(), start: nullableTime, end: nullableTime, limit: z.number().int().nullable() }),
  top_errors: z.object({ service: z.string(), start: nullableTime, end: nullableTime, limit: z.number().int().nullable() }),
  get_metrics: z.object({ service: z.string(), metric: z.string(), start: nullableTime, end: nullableTime }),
  get_traces: z.object({ service: z.string(), start: nullableTime, end: nullableTime, status: z.enum(["error", "ok", "any"]).nullable(), limit: z.number().int().nullable() }),
  get_audit_events: z.object({ target: z.string(), start: nullableTime, end: nullableTime }),
  get_recent_changes: z.object({ service: z.string(), hours: z.number().int().nullable() }),
};
export type DataToolName = keyof typeof INPUTS;
export const isDataTool = (name: string): name is DataToolName => name in INPUTS;

export const VerdictInputSchema = z.object({
  status: z.enum(["concluded", "inconclusive"]),
  severity: z.enum(SEVERITIES),
  category: z.enum(["deployment", "infrastructure", "database", "dependency", "security", "configuration", "unknown"]),
  summary: z.string().min(1),
  root_cause: z.string().min(1),
  confidence: z.enum(["high", "medium", "low"]),
  evidence: z.array(z.object({ claim: z.string(), tool_call_id: z.string(), source_link: z.string().nullable() })),
  ruled_out: z.array(z.string()),
  blast_radius: z.object({ services: z.array(z.string()), user_impact: z.string() }),
  next_checks: z.array(z.string()),
});
export type VerdictInput = z.infer<typeof VerdictInputSchema>;

// ---------------------------------------------------------------- execution

const clamp = (value: number | null, max: number) => Math.max(1, Math.min(value ?? max, max));

export interface ToolOutcome {
  /** What the LLM sees: redacted, truncated JSON. */
  text: string;
  isError: boolean;
}

/** Redact first (so a placeholder is never cut in half), then truncate. */
export function toResultText(value: unknown, maxChars = MAX_RESULT_CHARS): string {
  const text = JSON.stringify(redactDeep(value));
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}… [truncated: ${text.length - maxChars} more characters; narrow the query or the time window]`;
}

/** Run one data tool against the connector. Never throws: problems come back as error results. */
export async function runDataTool(
  name: DataToolName,
  rawInput: unknown,
  toolCallId: string,
  connector: Connector,
  alertFiredAt: Date,
  /** Max characters of the result the model sees (smaller for slow local models). */
  maxChars = MAX_RESULT_CHARS,
): Promise<ToolOutcome> {
  const parsed = INPUTS[name].safeParse(rawInput);
  if (!parsed.success) {
    return { text: toResultText({ tool_call_id: toolCallId, error: `invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` }, maxChars), isError: true };
  }
  const input = parsed.data as any;
  const window = (defaultBeforeMin: number): TimeRange => ({
    start: input.start ? toUtcDate(input.start) : new Date(alertFiredAt.getTime() - defaultBeforeMin * 60_000),
    end: input.end ? toUtcDate(input.end) : new Date(alertFiredAt.getTime() + 10 * 60_000),
  });
  try {
    let result: Record<string, unknown>;
    switch (name) {
      case "query_logs": {
        const range = window(60);
        const lines = await connector.queryLogs(input.service, input.query, range, clamp(input.limit, 50));
        result = { service: input.service, query: input.query, window: range, count: lines.length, lines };
        break;
      }
      case "top_errors": {
        const range = window(60);
        const errors = await connector.topErrors(input.service, range, clamp(input.limit, 10));
        result = { service: input.service, window: range, groups: errors };
        break;
      }
      case "get_metrics": {
        const range = window(60);
        const m = await connector.getMetrics(input.service, input.metric, range);
        result = m.points.length
          ? { service: input.service, metric: m.metric, window: range, points: m.points }
          : { service: input.service, metric: m.metric, window: range, points: [], note: "no data for this metric", available_metrics: m.available };
        break;
      }
      case "get_traces": {
        const range = window(60);
        const traces = await connector.getTraces(input.service, range, input.status ?? "error", clamp(input.limit, 10));
        result = { service: input.service, window: range, count: traces.length, traces };
        break;
      }
      case "get_audit_events": {
        const range = window(24 * 60);
        const events = await connector.getAuditEvents(input.target, range);
        result = { target: input.target, window: range, count: events.length, events };
        break;
      }
      case "get_recent_changes": {
        const hours = clamp(input.hours, 24);
        const changes = await connector.getRecentChanges(input.service, hours, alertFiredAt);
        result = { service: input.service, hours, count: changes.length, changes };
        break;
      }
    }
    return { text: toResultText({ tool_call_id: toolCallId, ...result }, maxChars), isError: false };
  } catch (e) {
    return { text: toResultText({ tool_call_id: toolCallId, error: (e as Error).message }, maxChars), isError: true };
  }
}

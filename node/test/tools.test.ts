/** The investigation tools: strict definitions, validation, limits, redaction then truncation. */

import { describe, expect, it } from "vitest";
import { MockConnector } from "../src/connectors/mock.js";
import { ALL_TOOLS, DATA_TOOLS, MAX_RESULT_CHARS, runDataTool, toResultText } from "../src/agent/tools.js";

const FIRED = new Date("2026-11-19T10:00:00Z");
const connector = new MockConnector("bad_deploy_datadog", FIRED);
const run = (name: any, input: unknown) => runDataTool(name, input, "tc_1", connector, FIRED);

it("has the six FR5 tools plus submit_verdict", () => {
  expect(DATA_TOOLS.map((t) => t.name)).toEqual(["query_logs", "top_errors", "get_metrics", "get_traces", "get_audit_events", "get_recent_changes"]);
  expect(ALL_TOOLS.at(-1)!.name).toBe("submit_verdict");
});

it("every tool is strict: all properties required, no extra properties, no unsupported constraints", () => {
  const check = (schema: any, where: string) => {
    if (schema.anyOf) return schema.anyOf.forEach((s: any, i: number) => check(s, `${where}|${i}`));
    for (const banned of ["minimum", "maximum", "minLength", "maxLength", "multipleOf"]) expect(schema[banned], `${where}.${banned}`).toBeUndefined();
    if (schema.type === "object") {
      expect(schema.additionalProperties, where).toBe(false);
      expect([...schema.required].sort(), where).toEqual(Object.keys(schema.properties).sort());
      for (const [k, v] of Object.entries(schema.properties)) check(v, `${where}.${k}`);
    }
    if (schema.type === "array") check(schema.items, `${where}[]`);
  };
  for (const t of ALL_TOOLS) {
    expect(t.strict, t.name).toBe(true);
    check(t.input_schema, t.name);
  }
});

describe("results", () => {
  it("start with the tool_call_id and are redacted", async () => {
    const out = await run("query_logs", { service: "checkout-api", query: "*", start: null, end: null, limit: null });
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.text).tool_call_id).toBe("tc_1");
    expect(out.text).not.toContain("jane.doe@gmail.com");
    expect(out.text).not.toContain("sk_live_");
    expect(out.text).not.toContain("4111 1111");
    expect(out.text).toContain("<EMAIL>");
  });

  it("are cut to about 4,000 characters, after redaction", () => {
    const text = toResultText({ lines: Array.from({ length: 400 }, (_, i) => `line ${i} from admin@corp.example`) });
    expect(text.length).toBeLessThan(MAX_RESULT_CHARS + 120);
    expect(text).toContain("[truncated:");
    expect(text).not.toContain("admin@corp");
    expect(text).not.toMatch(/<EMAI$|<EM…/); // never a half placeholder
  });

  it("limits are capped (50 log lines, 10 error groups / traces, 24 hours)", async () => {
    const logs = JSON.parse((await run("query_logs", { service: "checkout-api", query: "*", start: "2026-11-19T00:00:00Z", end: "2026-11-20T00:00:00Z", limit: 999 })).text);
    expect(logs.count).toBeLessThanOrEqual(50);
    const changes = JSON.parse((await run("get_recent_changes", { service: "checkout-api", hours: 500 })).text);
    expect(changes.hours).toBe(24);
  });

  it("bad arguments and bad times come back as error results, not exceptions", async () => {
    expect((await run("query_logs", { service: 1 })).isError).toBe(true);
    const bad = await run("get_metrics", { service: "checkout-api", metric: "x", start: "yesterday-ish", end: null });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("invalid datetime");
  });

  it("an unknown metric lists the available ones", async () => {
    const out = JSON.parse((await run("get_metrics", { service: "checkout-api", metric: "nope", start: null, end: null })).text);
    expect(out.available_metrics).toContain("http.5xx_rate_pct");
  });
});

/** The mock connector: scenario data placed relative to the alert time, filtered like a real backend. */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { connectorFor } from "../src/connectors/index.js";
import { MockConnector, SCENARIOS_DIR } from "../src/connectors/mock.js";
import { loadSettings } from "../src/settings.js";
import { testRegistry } from "./helpers.js";

const FIRED = new Date("2026-11-19T10:00:00Z");
const hourBefore = { start: new Date(FIRED.getTime() - 3600_000), end: new Date(FIRED.getTime() + 600_000) };
const mock = (scenario = "bad_deploy_datadog") => new MockConnector(scenario, FIRED);

it("every registered mock source has a scenario with all six data files and an alert", () => {
  for (const source of testRegistry().sources.values()) {
    if (source.connector !== "mock") continue; // e.g. the polled Azure demo source reads live logs
    for (const kind of ["alert", "logs", "metrics", "traces", "audit", "changes"]) {
      expect(fs.existsSync(path.join(SCENARIOS_DIR, source.scenario!, `${kind}.json`)), `${source.scenario}/${kind}`).toBe(true);
    }
  }
});

describe("logs", () => {
  it("are placed relative to the alert time and filtered by service and window", async () => {
    const lines = await mock().queryLogs("checkout-api", "*", hourBefore, 50);
    expect(lines.length).toBeGreaterThan(5);
    expect(lines.every((l) => l.service === "checkout-api")).toBe(true);
    expect(lines[0].time < lines.at(-1)!.time).toBe(true);
    const deploy = lines.find((l) => l.message.includes("Starting checkout-api v2.14.0"))!;
    expect(deploy.time).toBe("2026-11-19T09:48:00.000Z"); // 12 minutes before the alert
  });
  it("match all query words, case-insensitive", async () => {
    const lines = await mock().queryLogs("checkout-api", "nullpointerexception PAYMENTCLIENT", hourBefore, 50);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.message.includes("NullPointerException"))).toBe(true);
  });
  it("respect the limit and the window", async () => {
    expect(await mock().queryLogs("checkout-api", "*", hourBefore, 2)).toHaveLength(2);
    const late = { start: new Date(FIRED.getTime() + 3600_000), end: new Date(FIRED.getTime() + 7200_000) };
    expect(await mock().queryLogs("checkout-api", "*", late, 50)).toEqual([]);
  });
});

it("top errors are grouped and counted", async () => {
  const groups = await mock().topErrors("checkout-api", hourBefore, 10);
  expect(groups[0].message).toContain("NullPointerException");
  expect(groups[0].count).toBeGreaterThanOrEqual(3);
});

it("metrics list what is available for an unknown metric", async () => {
  const known = await mock().getMetrics("checkout-api", "http.5xx_rate_pct", hourBefore);
  expect(known.points.at(-1)!.value).toBe(12.4);
  const unknown = await mock().getMetrics("checkout-api", "nope", hourBefore);
  expect(unknown.points).toEqual([]);
  expect(unknown.available).toContain("http.5xx_rate_pct");
});

it("traces filter by status", async () => {
  const errors = await mock().getTraces("checkout-api", hourBefore, "error", 10);
  expect(errors.length).toBeGreaterThan(0);
  expect(errors.every((t) => t.status === "error")).toBe(true);
  expect((await mock().getTraces("checkout-api", hourBefore, "any", 10)).length).toBeGreaterThan(errors.length);
});

it("audit events match a service or a resource", async () => {
  const day = { start: new Date(FIRED.getTime() - 86400_000), end: FIRED };
  const byService = await mock("iam_change_azure").getAuditEvents("auth-gateway", day);
  expect(byService.some((e) => e.action.includes("roleAssignments/delete"))).toBe(true);
  expect((await mock("iam_change_azure").getAuditEvents("kv-auth-prod", day)).length).toBe(1);
});

it("recent changes look back the given hours from the alert", async () => {
  expect((await mock().getRecentChanges("checkout-api", 24, FIRED)).map((c) => c.type)).toEqual(["feature_flag", "deploy"]);
  expect((await mock().getRecentChanges("checkout-api", 1, FIRED)).map((c) => c.type)).toEqual(["deploy"]);
  // db_pool: no orders-service deploy in the last 24 hours (the last one was 26 hours ago).
  expect(await mock("db_pool_cloudwatch").getRecentChanges("orders-service", 24, FIRED)).toEqual([]);
});

it("an unknown scenario or a real connector is refused", () => {
  expect(() => mock("nope")).toThrow(/unknown mock scenario/);
  const source = { ...testRegistry().get("datadog-prod")!, connector: "real" as const };
  expect(() => connectorFor(source, FIRED, loadSettings({}, {}))).toThrow(/not available yet/);
});

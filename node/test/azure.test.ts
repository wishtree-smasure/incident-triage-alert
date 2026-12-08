/** The Azure connector: KQL built safely, the query client, and each lookup mapped to the common shapes. No network. */

import { describe, expect, it } from "vitest";
import { runDataTool } from "../src/agent/tools.js";
import {
  AzureConnector, AzureLogsClient, AzureLogsError, METRICS, NO_ACTIVITY_LOG, kqlString, metricStepMin, sourcePath, type LogsClient, type Row,
} from "../src/connectors/azure.js";
import { connectorFor } from "../src/connectors/index.js";
import { loadSettings } from "../src/settings.js";
import { testRegistry } from "./helpers.js";

const FIRED = new Date("2026-12-07T06:00:00Z");
const range = { start: new Date("2026-12-07T05:00:00Z"), end: new Date("2026-12-07T06:10:00Z") };

/** A LogsClient that records every query and answers from a list of [pattern, rows]. */
class FakeLogs implements LogsClient {
  queries: string[] = [];
  constructor(private readonly answers: [RegExp, Row[]][] = []) {}
  async query(kql: string): Promise<Row[]> {
    this.queries.push(kql);
    return this.answers.find(([pattern]) => pattern.test(kql))?.[1] ?? [];
  }
}

describe("KQL helpers", () => {
  it("a value from outside can never end a string and start code", () => {
    expect(kqlString("Fabrikam-App")).toBe('"Fabrikam-App"');
    expect(kqlString('x" | take 1 //')).toBe('"x\\" | take 1 //"');
    expect(kqlString("a\\b")).toBe('"a\\\\b"');
    expect(kqlString("line1\nline2\u2028x")).toBe('"line1 line2 x"');
    expect(kqlString("x".repeat(500))).toHaveLength(202);
  });

  it("build-agent folders are dropped from source paths", () => {
    expect(sourcePath("D:\\a\\1\\s\\Shop\\Web\\Storage.cs")).toBe("Shop/Web/Storage.cs");
    expect(sourcePath("/home/vsts/work/1/s/src/app.ts")).toBe("src/app.ts");
    expect(sourcePath("src/app.ts")).toBe("src/app.ts");
  });

  it("a metric comes back in a couple of dozen points whatever the window", () => {
    const minutes = (m: number) => ({ start: new Date(FIRED.getTime() - m * 60_000), end: FIRED });
    expect([20, 70, 360, 1440, 10_000].map((m) => metricStepMin(minutes(m)))).toEqual([1, 5, 15, 60, 360]);
  });
});

describe("the query client", () => {
  const client = (fetchFn: typeof fetch) => new AzureLogsClient({ baseUrl: "https://logs.example/v1/", workspace: "DEMO WS", apiKey: "DEMO_KEY", fetch: fetchFn, timeoutMs: 5000 });

  it("posts the query with the API key and returns rows as objects", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const rows = await client(async (url, init) => {
      seen = { url: String(url), init: init! };
      return new Response(JSON.stringify({ tables: [{ name: "PrimaryResult", columns: [{ name: "App" }, { name: "n" }], rows: [["a", 1], ["b", 2]] }] }));
    }).query("AppRequests | take 2");
    expect(rows).toEqual([{ App: "a", n: 1 }, { App: "b", n: 2 }]);
    expect(seen!.url).toBe("https://logs.example/v1/workspaces/DEMO%20WS/query");
    expect((seen!.init.headers as Record<string, string>)["x-api-key"]).toBe("DEMO_KEY");
    expect(JSON.parse(String(seen!.init.body))).toEqual({ query: "AppRequests | take 2" });
  });

  it("an error answer says what Azure said was wrong", async () => {
    const body = { error: { message: "The request had some invalid properties", innererror: { message: "A recognition error occurred.", innererror: { message: "Query could not be parsed at 'first'" } } } };
    await expect(client(async () => new Response(JSON.stringify(body), { status: 400 })).query("x"))
      .rejects.toThrow("Azure Monitor Logs returned 400: Query could not be parsed at 'first'");
    await expect(client(async () => new Response("nope", { status: 503 })).query("x")).rejects.toThrow("Azure Monitor Logs returned 503");
  });

  it("no connection, or an answer that is not JSON, is an AzureLogsError", async () => {
    const down = client(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); });
    await expect(down.query("x")).rejects.toThrow("cannot reach Azure Monitor Logs (logs.example): ENOTFOUND");
    await expect(down.query("x")).rejects.toBeInstanceOf(AzureLogsError);
    await expect(client(async () => new Response("<html>")).query("x")).rejects.toThrow("not JSON");
    expect(await client(async () => new Response("{}")).query("x")).toEqual([]);
  });
});

describe("lookups", () => {
  it("logs: traces, exceptions and failed requests of one application, searched by words", async () => {
    const logs = new FakeLogs([[/union/, [
      { TimeGenerated: "2026-12-07T05:42:31.5910815Z", Level: "ERROR", Message: "System.NullReferenceException: Object reference not set | at Shop.Storage.Get (D:\\a\\1\\s\\Shop\\Storage.cs:line 76) | during GET Customers/Details" },
    ]]]);
    const lines = await new AzureConnector(logs).queryLogs("Fabrikam-App", 'null  "storage', range, 50);
    expect(lines).toEqual([{ time: "2026-12-07T05:42:31.591Z", service: "Fabrikam-App", level: "ERROR",
      message: "System.NullReferenceException: Object reference not set | at Shop.Storage.Get (Shop/Storage.cs:line 76) | during GET Customers/Details" }]);
    const kql = logs.queries[0];
    expect(kql).toContain('AppRoleName =~ "Fabrikam-App"');
    expect(kql).toContain("TimeGenerated between (datetime(2026-12-07T05:00:00.000Z) .. datetime(2026-12-07T06:10:00.000Z))");
    expect(kql).toContain('| where Text contains "null" and Text contains "\\"storage"');
    expect(kql).toContain("| take 50");
    // "*" searches nothing: every line matches
    await new AzureConnector(logs).queryLogs("Fabrikam-App", "*", range, 5);
    expect(logs.queries[1]).not.toContain("Text contains");
  });

  it("a hostile service name stays inside its quotes", async () => {
    const logs = new FakeLogs();
    await new AzureConnector(logs).topErrors('x" or 1==1 | project Secret //', range, 10);
    expect(logs.queries[0]).toContain('AppRoleName =~ "x\\" or 1==1 | project Secret //"');
  });

  it("top errors: one group per kind of exception, with where it was raised", async () => {
    const logs = new FakeLogs([[/AppExceptions/, [{
      ProblemId: "p1", Events: 385, FirstSeen: "2026-12-07T04:50:23Z", LastSeen: "2026-12-07T05:48:35Z", Kind: "System.NullReferenceException",
      Message: "Object reference not set to an instance of an object.", Method: "Shop.Storage.Get", File: "D:\\a\\1\\s\\Shop\\Storage.cs", Line: 76, Operation: "GET Customers/Details",
    }]]]);
    expect(await new AzureConnector(logs).topErrors("Fabrikam-App", range, 10)).toEqual([{
      message: "System.NullReferenceException: Object reference not set to an instance of an object. | at Shop.Storage.Get (Shop/Storage.cs:line 76) | during GET Customers/Details",
      count: 385, first_seen: "2026-12-07T04:50:23.000Z", last_seen: "2026-12-07T05:48:35.000Z",
    }]);
    expect(logs.queries[0]).toContain("sum(ItemCount)"); // sampled rows count for all the events they stand for
  });

  it("metrics: a known metric is a time series, an unknown one lists what is available", async () => {
    const logs = new FakeLogs([[/AppRequests/, [{ TimeGenerated: "2026-12-07T05:00:00Z", Value: 46.5 }, { TimeGenerated: "2026-12-07T05:05:00Z", Value: null }]]]);
    const azure = new AzureConnector(logs);
    const m = await azure.getMetrics("Fabrikam-App", "requests.failed_pct", range);
    expect(m.points).toEqual([{ time: "2026-12-07T05:00:00.000Z", value: 46.5 }]);
    expect(logs.queries[0]).toContain("by bin(TimeGenerated, 5m)");
    const unknown = await azure.getMetrics("Fabrikam-App", "http.5xx_rate_pct", range);
    expect(unknown.points).toEqual([]);
    expect(unknown.available).toEqual(Object.keys(METRICS));
    expect(logs.queries).toHaveLength(1); // nothing was asked of Azure for the unknown metric
  });

  it("traces: requests with the calls they made and the exception they raised", async () => {
    const logs = new FakeLogs([[/AppRequests/, [
      { TimeGenerated: "2026-12-07T05:34:27Z", Name: "GET Customers/Details", ResultCode: "500", Success: false, DurationMs: 39.46, Spans: "SQL db ok 6ms > Azure table t FAILED 404 24ms", Error: "System.NullReferenceException: Object reference not set" },
      { TimeGenerated: "2026-12-07T05:35:00Z", Name: "GET Home/Index", ResultCode: "200", Success: true, DurationMs: 166.2, Spans: "", Error: "" },
    ]]]);
    const spans = await new AzureConnector(logs).getTraces("Fabrikam-App", range, "error", 10);
    expect(spans[0]).toEqual({ time: "2026-12-07T05:34:27.000Z", service: "Fabrikam-App", name: "GET Customers/Details -> 500", status: "error", duration_ms: 39,
      error: "System.NullReferenceException: Object reference not set", spans: "SQL db ok 6ms > Azure table t FAILED 404 24ms" });
    expect(spans[1]).toEqual({ time: "2026-12-07T05:35:00.000Z", service: "Fabrikam-App", name: "GET Home/Index -> 200", status: "ok", duration_ms: 166 });
    expect(logs.queries[0]).toContain("and Success == false");
    await new AzureConnector(logs).getTraces("Fabrikam-App", range, "any", 10);
    expect(logs.queries[1]).not.toContain("and Success ==");
  });

  it("audit events and changes come from the Activity Log", async () => {
    const row = { TimeGenerated: "2026-12-07T05:10:00Z", Caller: "ops@example.com", OperationNameValue: "Microsoft.Web/sites/config/write", ActivityStatusValue: "Success", ResourceId: "/subscriptions/s/resourcegroups/rg/providers/microsoft.web/sites/fabrikam-app", ResourceGroup: "rg", Resource: "fabrikam-app" };
    const logs = new FakeLogs([[/AzureActivity/, [row]]]);
    const azure = new AzureConnector(logs);
    expect(await azure.getAuditEvents("Fabrikam-App", range)).toEqual([{ time: "2026-12-07T05:10:00.000Z", service: "rg", actor: "ops@example.com",
      action: "Microsoft.Web/sites/config/write", resource: row.ResourceId, details: "Success" }]);
    expect(await azure.getRecentChanges("Fabrikam-App", 24, FIRED)).toEqual([{ time: "2026-12-07T05:10:00.000Z", service: "Fabrikam-App", type: "azure_operation",
      description: "Microsoft.Web/sites/config/write on fabrikam-app (Success)", by: "ops@example.com" }]);
    expect(logs.queries[1]).toContain('endswith "/write"');
  });

  it("an empty Activity Log is reported as unavailable, not as 'nothing changed'", async () => {
    const logs = new FakeLogs(); // no rows for anything, as in the demo workspace
    const azure = new AzureConnector(logs);
    await expect(azure.getAuditEvents("Fabrikam-App", range)).rejects.toThrow(NO_ACTIVITY_LOG);
    await expect(azure.getRecentChanges("Fabrikam-App", 24, FIRED)).rejects.toThrow(NO_ACTIVITY_LOG);
    expect(logs.queries.filter((q) => q.includes("ago(7d)"))).toHaveLength(1); // checked once, then remembered

    // The model sees that as an error result, so it cannot conclude "no changes were made".
    const out = await runDataTool("get_recent_changes", { service: "Fabrikam-App", hours: null }, "tc_2", azure, FIRED);
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.text).error).toContain("do not read this as 'nothing changed'");
  });

  it("an Activity Log that has events, but none for this target, is simply empty", async () => {
    const logs = new FakeLogs([[/ago\(7d\)/, [{ TimeGenerated: "2026-12-06T00:00:00Z" }]]]);
    expect(await new AzureConnector(logs).getAuditEvents("Fabrikam-App", range)).toEqual([]);
  });
});

it("the azure-demo source uses the Azure connector, with the public demo workspace by default", () => {
  const source = testRegistry().get("azure-demo")!;
  expect(source.connector).toBe("azure_logs");
  const settings = loadSettings({}, {});
  expect([settings.azure_demo, settings.azure_logs_workspace, settings.azure_logs_api_key]).toEqual([false, "DEMO_WORKSPACE", "DEMO_KEY"]);
  expect(connectorFor(source, FIRED, settings)).toBeInstanceOf(AzureConnector);
});

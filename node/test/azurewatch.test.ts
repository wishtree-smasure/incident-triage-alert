/** The Azure watcher: request logs become API calls, spikes become alerts, and the app takes them in like webhook alerts. */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AzureWatcher, EXCEPTIONS_QUERY, REQUESTS_QUERY, RETRY_SEC, exceptionAlerts, requestAlerts, shortMethod, toApiCall,
} from "../src/azurewatch.js";
import type { LogsClient, Row } from "../src/connectors/azure.js";
import { codeLocation } from "../src/location.js";
import type { NormalizedAlert } from "../src/models.js";
import { TrafficStore } from "../src/traffic.js";
import { makeApp, postSigned, testRegistry, type TestApp } from "./helpers.js";

const source = testRegistry().get("azure-demo")!;
const AT = new Date("2026-12-07T06:00:00Z");

const request = (over: Row = {}): Row => ({
  TimeGenerated: "2026-12-07T05:39:45.54662Z", AppRoleName: "Fabrikam-App", Name: "GET Customers/Details",
  Url: "http://shop.example/Customers/Details/12", ResultCode: "500", Success: false, DurationMs: 39.4606, Ingested: "2026-12-07T05:40:20.1Z", ...over,
});

describe("request logs as API calls", () => {
  it("the operation name is the route, so calls group by API", () => {
    expect(toApiCall(request())).toEqual({ app: "Fabrikam-App", method: "GET", path: "/Customers/Details", status: 500, duration_ms: 39.4606, time: new Date("2026-12-07T05:39:45.546Z") });
    expect(toApiCall(request({ Name: "POST /api/orders?x=1", ResultCode: "201", Success: true }))).toMatchObject({ method: "POST", path: "/api/orders", status: 201 });
    expect(toApiCall(request({ Name: "GET", Url: "https://x.example/reports/7?y=2", ResultCode: "200" }))).toMatchObject({ method: "GET", path: "/reports/7" });
    expect(toApiCall(request({ Name: "GET /**" }))).toMatchObject({ path: "/**" });
  });

  it("an operation that is not HTTP (a timer function) is a RUN that worked (200) or did not (500)", () => {
    expect(toApiCall(request({ Name: "Function2", Url: "", ResultCode: "0", Success: false }))).toMatchObject({ method: "RUN", path: "/Function2", status: 500 });
    expect(toApiCall(request({ Name: "Function2", Url: "", ResultCode: "0", Success: true }))).toMatchObject({ method: "RUN", status: 200 });
  });

  it("rows without an application or a time are skipped", () => {
    expect(toApiCall(request({ AppRoleName: "" }))).toBeNull();
    expect(toApiCall(request({ TimeGenerated: "soon" }))).toBeNull();
  });
});

describe("spike rules", () => {
  const exception = (over: Row = {}): Row => ({
    AppRoleName: "Fabrikam-App", ProblemId: "System.NullReferenceException at Shop.Web.Storage.GetData", cur: 58, base: 192,
    type: "System.NullReferenceException", message: "Object reference not set to an instance of an object.", method: "Shop.Web.Storage.GetData",
    operation: "GET Customers/Details", file: "D:\\a\\1\\s\\Shop\\Web\\Storage.cs", line: 76, ...over,
  });

  it("async state machines are named after the method that was written", () => {
    expect(shortMethod("Shop.Web.Storage.GetData")).toBe("Storage.GetData");
    expect(shortMethod("LoadGenerator.Function1+<Run>d__2.MoveNext")).toBe("Function1.Run");
    expect(shortMethod("Unknown")).toBe("");
  });

  it("an exception at 2.5x its usual rate is a SEV2 alert that points at the line of code", () => {
    const [a, ...rest] = exceptionAlerts([exception()], source, AT); // usual: 192 / 12 = 16 per 5 minutes; now 58
    expect(rest).toEqual([]);
    expect(a).toMatchObject({
      source_id: "azure-demo", source_type: "azure_monitor", service: "Fabrikam-App", severity_hint: "SEV2",
      title: "Exception spike: NullReferenceException in Storage.GetData", resource: "Shop/Web/Storage.cs:76", fired_at: AT,
    });
    expect(a.description).toContain("58 System.NullReferenceException exceptions in the last 5 minutes: 3.6x the usual 16 per 5 minutes");
    expect(a.description).toContain("During: GET Customers/Details");
    expect(a.labels).toMatchObject({ rule: "exception_spike", file: "Shop/Web/Storage.cs", line: "76", function: "Storage.GetData", language: ".NET" });
    expect(codeLocation(a)).toMatchObject({ path: "Shop/Web/Storage.cs", line: 76, function: "Storage.GetData" });
  });

  it("the usual rate, a small count, or a steady error is not a spike", () => {
    expect(exceptionAlerts([exception({ cur: 39 })], source, AT)).toEqual([]); // 2.4x
    expect(exceptionAlerts([exception({ cur: 9, base: 12 })], source, AT)).toEqual([]); // 9x, but fewer than 10
    expect(exceptionAlerts([exception({ cur: 40, base: 480 })], source, AT)).toEqual([]); // always failing: the failure-rate rule's job
  });

  it("a kind of exception not seen in the hour before is a new exception", () => {
    const [a] = exceptionAlerts([exception({ cur: 6, base: 0, file: "", line: 0, method: "Unknown", type: "java.lang.OutOfMemoryError", ProblemId: "java.lang.OutOfMemoryError" })], source, AT);
    expect(a.title).toBe("New exception: OutOfMemoryError");
    expect(a.resource).toBe("java.lang.OutOfMemoryError");
    expect(a.description).toContain("none in the hour before");
    expect(a.labels.file).toBeUndefined();
    expect(exceptionAlerts([exception({ cur: 4, base: 0 })], source, AT)).toEqual([]);
  });

  const requests = (over: Row = {}): Row => ({ AppRoleName: "ch1-loadfunc", cur: 20, cur_failed: 20, cur_p95: 8, base: 240, base_failed: 238, base_p95: 10, top_failed: "Function2", ...over });

  it("half or more of the requests failing is a show stopper; a fifth is SEV2", () => {
    const [most] = requestAlerts([requests()], source, AT);
    expect(most).toMatchObject({ service: "ch1-loadfunc", title: "Most requests are failing", severity_hint: "SEV1", resource: null, labels: { operation: "Function2" } });
    expect(most.description).toBe("100% of requests failed in the last 5 minutes (20 of 20).\nIn the hour before it was 99%.\nFailing most: Function2");
    const [high] = requestAlerts([requests({ cur: 5117, cur_failed: 2380, base: 52_550, base_failed: 19_161, top_failed: "GET Customers/Details" })], source, AT);
    expect(high).toMatchObject({ title: "High request failure rate", severity_hint: "SEV2", labels: { rule: "failure_rate", failed_pct: "47", usual_failed_pct: "36" } });
    expect(requestAlerts([requests({ cur_failed: 3 })], source, AT)).toEqual([]); // 15%
    expect(requestAlerts([requests({ cur: 9, cur_failed: 9 })], source, AT)).toEqual([]); // too few requests to judge
  });

  it("p95 of 2 s or more and twice the hour before is a response time spike (SEV3)", () => {
    const [slow] = requestAlerts([requests({ cur_failed: 0, cur_p95: 5221.2, base_p95: 1200 })], source, AT);
    expect(slow).toMatchObject({ title: "Response time spike", severity_hint: "SEV3", resource: null });
    expect(slow.description).toContain("5,221 ms or more in the last 5 minutes (p95): 4.4x the 1,200 ms of the hour before");
    expect(requestAlerts([requests({ cur_failed: 0, cur_p95: 5221, base_p95: 7725 })], source, AT)).toEqual([]); // slow, but as slow as usual
    expect(requestAlerts([requests({ cur_failed: 0, cur_p95: 1500, base_p95: 100 })], source, AT)).toEqual([]); // 15x, but under 2 s
  });
});

describe("the watcher", () => {
  class FakeLogs implements LogsClient {
    queries: string[] = [];
    requests: Row[] = [];
    exceptions: Row[] = [];
    rates: Row[] = [];
    fail: string | null = null;
    async query(kql: string): Promise<Row[]> {
      this.queries.push(kql);
      if (this.fail) throw new Error(this.fail);
      if (kql === EXCEPTIONS_QUERY) return this.exceptions;
      if (kql === REQUESTS_QUERY) return this.rates;
      return this.requests;
    }
  }

  function setup() {
    const logs = new FakeLogs();
    const traffic = new TrafficStore();
    const taken: NormalizedAlert[] = [];
    let now = AT;
    const watcher = new AzureWatcher({ client: logs, source, traffic, backfillHours: 24, now: () => now, ingest: async (_s, a) => void taken.push(a) });
    return { logs, traffic, taken, watcher, later: (minutes: number) => (now = new Date(now.getTime() + minutes * 60_000)) };
  }

  it("the first poll loads a day of requests; later polls ask only for what Azure ingested since", async () => {
    const { logs, traffic, watcher } = setup();
    logs.requests = [request(), request({ TimeGenerated: "2026-12-07T05:41:00Z", Name: "GET Home/Index", ResultCode: "200", Success: true, Ingested: "2026-12-07T05:41:30.7654321Z" })];
    const status = await watcher.pollOnce();
    expect(status).toMatchObject({ ok: true, error: "", calls: 2, alerts: 0, apps: ["Fabrikam-App"], checked_at: AT });
    expect(traffic.calls.map((c) => c.path)).toEqual(["/Customers/Details", "/Home/Index"]);
    expect(logs.queries[0]).toContain("TimeGenerated > ago(24h)");

    logs.requests = [request({ TimeGenerated: "2026-12-07T05:43:00Z", AppRoleName: "petclinic", Ingested: "2026-12-07T05:43:40Z" })];
    await watcher.pollOnce();
    expect(logs.queries[3]).toContain("ingestion_time() > datetime(2026-12-07T05:41:30.7654321Z)"); // Azure's own timestamp, in full
    expect(traffic.calls).toHaveLength(3);
    expect(watcher.status).toMatchObject({ calls: 3, apps: ["Fabrikam-App", "petclinic"] });
  });

  it("after a restart, requests that are already saved are not added again", async () => {
    const { logs, traffic, watcher } = setup();
    await traffic.add([toApiCall(request())!]);
    logs.requests = [request(), request({ TimeGenerated: "2026-12-07T05:41:00Z" })];
    expect((await watcher.pollOnce()).calls).toBe(1);
    expect(traffic.calls).toHaveLength(2);
    expect(watcher.status.apps).toEqual(["Fabrikam-App"]);
  });

  it("a spike is raised once, and again only after 15 minutes if it is still going on", async () => {
    const { logs, taken, watcher, later } = setup();
    logs.rates = [{ AppRoleName: "ch1-loadfunc", cur: 20, cur_failed: 20, cur_p95: 8, base: 240, base_failed: 240, base_p95: 10, top_failed: "Function2" }];
    await watcher.pollOnce();
    expect(taken.map((a) => a.title)).toEqual(["Most requests are failing"]);
    expect(taken[0].fired_at).toEqual(new Date("2026-12-07T05:58:00Z")); // the end of the 5 minutes that were measured
    later(1);
    await watcher.pollOnce();
    later(13);
    await watcher.pollOnce();
    expect(taken).toHaveLength(1);
    later(1);
    await watcher.pollOnce();
    expect(taken).toHaveLength(2);
    expect(watcher.status).toMatchObject({ alerts: 2, apps: ["ch1-loadfunc"] });
  });

  it("when Azure cannot be reached the reason is kept, and the next poll recovers", async () => {
    const { logs, watcher } = setup();
    logs.fail = "cannot reach Azure Monitor Logs (api.loganalytics.io): ENOTFOUND";
    expect(await watcher.pollOnce()).toMatchObject({ ok: false, error: logs.fail, calls: 0 });
    logs.fail = null;
    logs.requests = [request()];
    expect(await watcher.pollOnce()).toMatchObject({ ok: true, error: "", calls: 1 });
    expect(logs.queries.at(-3)).toContain("TimeGenerated > ago(24h)"); // nothing was loaded before, so it is still the first load
  });

  it("failed checks are counted in a row, and the last good check is remembered", async () => {
    const { logs, watcher, later } = setup();
    expect(await watcher.pollOnce()).toMatchObject({ ok: true, failures: 0, last_ok_at: AT });
    logs.fail = "cannot reach Azure Monitor Logs (api.loganalytics.io): no answer in 30 s";
    later(1);
    expect(await watcher.pollOnce()).toMatchObject({ ok: false, failures: 1, last_ok_at: AT });
    later(1);
    expect(await watcher.pollOnce()).toMatchObject({ ok: false, failures: 2, last_ok_at: AT });
    logs.fail = null;
    const good = later(1);
    expect(await watcher.pollOnce()).toMatchObject({ ok: true, failures: 0, last_ok_at: good });
  });

  it("a first failed check is tried again after 10 seconds; if that fails too, at the normal pace", async () => {
    vi.useFakeTimers();
    try {
      const { logs, watcher } = setup();
      const polls = () => logs.queries.filter((q) => q.startsWith("AppRequests")).length;
      logs.fail = "cannot reach Azure Monitor Logs (api.loganalytics.io): no answer in 30 s";
      const stop = watcher.start(60);
      await vi.advanceTimersByTimeAsync(0);
      expect([polls(), watcher.status.failures, watcher.status.retry_sec]).toEqual([1, 1, RETRY_SEC]);
      await vi.advanceTimersByTimeAsync(RETRY_SEC * 1000);
      expect([polls(), watcher.status.failures, watcher.status.retry_sec]).toEqual([2, 2, 60]); // no more hurrying
      await vi.advanceTimersByTimeAsync(40_000);
      expect(polls()).toBe(2);
      logs.fail = null;
      await vi.advanceTimersByTimeAsync(10_000); // the normal round, a minute after the start
      expect([polls(), watcher.status.ok, watcher.status.failures, watcher.status.retry_sec]).toEqual([3, true, 0, 0]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("in the app", () => {
  let app: TestApp;
  afterEach(() => app?.close());

  const spike = () => exceptionAlerts([{
    AppRoleName: "Fabrikam-App", ProblemId: "p", cur: 58, base: 192, type: "System.NullReferenceException", message: "Object reference not set to an instance of an object.",
    method: "Shop.Web.Storage.GetData", operation: "GET Customers/Details", file: "D:\\a\\1\\s\\Shop\\Web\\Storage.cs", line: 76,
  }], source, AT)[0];

  it("a spike is taken in like a webhook alert: listed, with a suggestion, the code location, and repeats merged", async () => {
    app = await makeApp();
    const first = await app.state.ingest(source, spike());
    expect(first).toMatchObject({ deduplicated: false, dedup_count: 1 });
    expect(await app.state.ingest(source, spike())).toEqual({ investigation_id: first.investigation_id, deduplicated: true, dedup_count: 2 });

    const inv = app.state.store.get(first.investigation_id)!;
    expect(inv).toMatchObject({ source_id: "azure-demo", service: "Fabrikam-App", dedup_count: 2 });
    expect(inv.suggestion!.cause).toContain("null"); // the playbook's NullReferenceException rule
    const page = (await app.inject(`/investigations/${inv.id}`)).body;
    expect(page).toContain("Exception spike: NullReferenceException in Storage.GetData");
    expect(page).toContain("Azure demo (live)");
    expect(page).toContain("Shop/Web/Storage.cs:76");
    expect((await app.inject("/")).body).toContain("Fabrikam-App");
  });

  it("nothing can be posted to the polled source: it has no secret to sign with", async () => {
    app = await makeApp();
    expect(testRegistry().acceptsWebhooks("azure-demo")).toBe(false);
    expect(testRegistry().acceptsWebhooks("azure-prod")).toBe(true);
    for (const endpoint of ["hooks", "requests"]) {
      const res = await postSigned(app, "azure-demo", { title: "x" }, { endpoint, secret: "" });
      expect(res.statusCode).toBe(403);
      expect(res.json().detail).toBe("this source does not accept webhooks");
    }
    expect(app.state.store.items.size).toBe(0);
  });

  it("the watcher is off unless AZURE_DEMO is set", async () => {
    app = await makeApp();
    expect(app.state.settings.azure_demo).toBe(false);
    expect(app.state.azure).toBeNull();
    expect((await app.inject("/?view=analysis")).body).not.toContain("Azure demo workspace");
  });

  it("the status line tells a single missed check from checks that keep failing", async () => {
    app = await makeApp();
    let fail = false;
    const client: LogsClient = { query: async () => { if (fail) throw new Error("cannot reach Azure Monitor Logs (api.loganalytics.io): no answer in 30 s"); return []; } };
    const watcher = new AzureWatcher({ client, source, traffic: app.state.traffic, backfillHours: 24, now: () => AT, ingest: async () => undefined });
    app.state.azure = watcher;
    const line = async () => /<p class="source-status[^>]*>[\s\S]*?<\/p>/.exec((await app.inject("/?view=analysis")).body)![0].replace(/\s+/g, " ");

    await watcher.pollOnce();
    expect(await line()).toContain("Azure demo workspace: live");
    fail = true;
    await watcher.pollOnce();
    watcher.status.retry_sec = 10; // set by the timer in start()
    const missed = await line();
    expect(missed).toContain('class="source-status hiccup"');
    expect(missed).toContain("one check failed, trying again in 10 seconds. Reason: cannot reach Azure Monitor Logs (api.loganalytics.io): no answer in 30 s.");
    expect(missed).toContain("The page shows the data up to the last good check, 11:30:00 IST.");
    await watcher.pollOnce();
    watcher.status.retry_sec = 60;
    const down = await line();
    expect(down).toContain('class="source-status bad"');
    expect(down).toContain("the last 2 checks failed, trying again in 60 seconds.");
  });
});

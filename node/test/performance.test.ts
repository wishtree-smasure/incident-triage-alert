/**
 * What keeps the app quick with 200,000 saved calls: calls indexed per application, analysis results
 * kept per application until its own calls or alerts change, a bounded API table, and a fast startup load.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { apiName, cacheability } from "../src/analysis.js";
import { API_ROWS } from "../src/app.js";
import { Database } from "../src/db.js";
import type { ApiCall } from "../src/models.js";
import { PROJECT_ROOT } from "../src/settings.js";
import { TrafficStore } from "../src/traffic.js";
import { makeApp, postSigned, type TestApp } from "./helpers.js";

const T0 = Date.UTC(2026, 10, 20, 6, 0);
const call = (app: string, i = 0, over: Partial<ApiCall> = {}): ApiCall => ({ app, method: "GET", path: "/items", status: 200, duration_ms: 20, time: new Date(T0 + i * 1000), ...over });
const postCalls = (app: TestApp, list: ApiCall[]) => postSigned(app, "inhouse-app", { calls: list.map((c) => ({ ...c, time: c.time.toISOString() })) }, { endpoint: "requests" });

describe("the traffic store's per-application lists", () => {
  it("each application's calls are kept together, oldest first", async () => {
    const store = new TrafficStore();
    await store.add([call("a", 1), call("b", 2), call("a", 3)]);
    await store.add([call("b", 4)]);
    expect(store.apps()).toEqual(["a", "b"]);
    expect(store.forApp("a").map((c) => c.time.getTime() - T0)).toEqual([1000, 3000]);
    expect(store.forApp("b")).toHaveLength(2);
    expect(store.forApp("nobody")).toEqual([]);
    expect(store.calls).toHaveLength(4);
  });

  it("an application's version goes up only when its own calls change", async () => {
    const store = new TrafficStore();
    await store.add([call("a"), call("b")]);
    const [a, b] = [store.versionOf("a"), store.versionOf("b")];
    await store.add([call("b", 5)]);
    expect(store.versionOf("a")).toBe(a);
    expect(store.versionOf("b")).toBe(b + 1);
    expect(store.versionOf("nobody")).toBe(0);
  });

  it("over the limit the oldest calls go, from the right applications; one left with none disappears", async () => {
    const store = new TrafficStore(4);
    await store.add([call("old", 1), call("old", 2), call("a", 3)]);
    const versionA = store.versionOf("a");
    await store.add([call("b", 4), call("b", 5), call("b", 6)]); // 6 calls, room for 4: both of "old" go
    expect(store.calls.map((c) => c.app)).toEqual(["a", "b", "b", "b"]);
    expect(store.apps()).toEqual(["a", "b"]);
    expect(store.forApp("old")).toEqual([]);
    expect(store.versionOf("a")).toBe(versionA); // nothing of "a" changed
    await store.add([call("b", 7)]); // now "a"'s only call is the oldest
    expect(store.apps()).toEqual(["b"]);
    expect(store.versionOf("a")).toBe(versionA + 1);
    expect(store.calls).toHaveLength(4);
    expect(store.forApp("b")).toHaveLength(4);
  });

  it("the lists always add up to the full list, whatever is added", async () => {
    const store = new TrafficStore(50);
    for (let round = 0; round < 40; round++) {
      await store.add(Array.from({ length: (round * 7) % 13 }, (_, i) => call(`app${(round + i) % 5}`, round * 100 + i)));
      const together = store.apps().flatMap((name) => store.forApp(name));
      expect(together).toHaveLength(store.calls.length);
      expect(new Set(together)).toEqual(new Set(store.calls));
      expect(store.calls.length).toBeLessThanOrEqual(50);
    }
  });

  it("a very large batch is taken in one go", async () => {
    const store = new TrafficStore();
    await store.add(Array.from({ length: 150_000 }, (_, i) => call(i % 2 ? "a" : "b", i)));
    expect([store.calls.length, store.forApp("a").length]).toEqual([150_000, 75_000]);
  });
});

describe("saved calls load fast and unchanged", () => {
  it("what was saved comes back the same, also rows the Python app wrote (no time zone, lower-case method)", async () => {
    const url = `sqlite:///${path.join(fs.mkdtempSync(path.join(os.tmpdir(), "perf-")), "t.db")}`;
    let db = await Database.open(url, PROJECT_ROOT);
    await db.addCalls([call("shop", 1, { method: "POST", path: "/checkout", status: 503, duration_ms: 812.5 })], 100);
    await db.run("INSERT INTO api_calls (app, method, path, status, duration_ms, time) VALUES (?, ?, ?, ?, ?, ?)", ["legacy", "get", "/old", 200, 7, "2026-11-20 06:00:05"]);
    await db.close();
    db = await Database.open(url, PROJECT_ROOT);
    const loaded = await db.loadCalls(100);
    expect(loaded).toEqual([
      { app: "shop", method: "POST", path: "/checkout", status: 503, duration_ms: 812.5, time: new Date(T0 + 1000) },
      { app: "legacy", method: "GET", path: "/old", status: 200, duration_ms: 7, time: new Date(T0 + 5000) },
    ]);
    expect(loaded[0].time).toBeInstanceOf(Date);
    await db.close();
  });

  it("the store indexes what it loads", async () => {
    const url = `sqlite:///${path.join(fs.mkdtempSync(path.join(os.tmpdir(), "perf-")), "t.db")}`;
    const db = await Database.open(url, PROJECT_ROOT);
    await db.addCalls([call("a", 1), call("b", 2), call("a", 3)], 100);
    const store = await new TrafficStore(100, db).load();
    expect(store.apps()).toEqual(["a", "b"]);
    expect(store.forApp("a")).toHaveLength(2);
    expect(store.versionOf("a")).toBeGreaterThan(0);
    await db.close();
  });
});

describe("names and verdicts are remembered, with the same answers", () => {
  it("apiName and cacheability give the same result the second time", () => {
    for (const p of ["/orders/1234/invoice?x=1", "/users/3fa85f64-5717-4562-b3fc-2c963f66afa6", "/", "/v2/products/"]) expect(apiName(p)).toBe(apiName(p));
    expect(apiName("/orders/1234/invoice?x=1")).toBe("/orders/{id}/invoice");
    expect(cacheability("GET", "/products")).toEqual(cacheability("GET", "/products"));
    expect(cacheability("GET", "/products")[0]).toBe("yes");
    expect(cacheability("POST", "/products")[0]).toBe("no"); // the method is part of what is remembered
    expect(cacheability("GET", "/cart")[0]).toBe("per-user");
  });
});

describe("analysis results per application", () => {
  const figure = (page: string, label: string) => new RegExp(`<div class="label">${label}</div><div class="value">([^<]*)</div>`).exec(page)?.[1];

  it("new calls for one application show up on its page at once; the other application's page stays the same", async () => {
    const app = await makeApp();
    await postCalls(app, [...Array.from({ length: 10 }, (_, i) => call("shop", i)), ...Array.from({ length: 4 }, (_, i) => call("billing", i))]);
    const shopBefore = (await app.inject("/?view=analysis&app=shop&partial=1"));
    const billingBefore = (await app.inject("/?view=analysis&app=billing&partial=1"));
    expect(figure(shopBefore.body, "API calls")).toBe("10");

    await postCalls(app, Array.from({ length: 5 }, (_, i) => call("shop", 100 + i, { status: 500 })));
    const shopAfter = (await app.inject("/?view=analysis&app=shop&partial=1")).body;
    expect(figure(shopAfter, "API calls")).toBe("15");
    expect(figure(shopAfter, "Server errors \\(5xx\\)")).toBe("33.3%");
    const table = (await app.inject("/?view=analysis&partial=1")).body;
    expect(table).toMatch(/data-peek="shop"/);
    expect(table).toContain('<td class="num">15</td>');
    // billing's own section of its page is unchanged; only the shared list of applications moved
    expect(figure((await app.inject("/?view=analysis&app=billing&partial=1")).body, "API calls")).toBe(figure(billingBefore.body, "API calls"));
    await app.close();
  });

  it("a new alert changes that application's open-alert count and health without new calls", async () => {
    const app = await makeApp();
    await postCalls(app, Array.from({ length: 10 }, (_, i) => call("shop", i)));
    expect(figure((await app.inject("/?view=analysis&app=shop&partial=1")).body, "Open alerts")).toBe("0");
    await postSigned(app, "inhouse-app", { title: "Checkout is down", service: "shop", severity: "SEV1", fired_at: "2026-11-20T06:00:00Z" });
    const page = (await app.inject("/?view=analysis&app=shop&partial=1")).body;
    expect(figure(page, "Open alerts")).toBe("1");
    expect(page).toContain("health-unhealthy"); // an open show stopper
    await app.close();
  });

  it("an application whose calls have all been dropped is no longer listed", async () => {
    const app = await makeApp();
    (app.state.traffic as { maxCalls: number }).maxCalls = 5;
    await postCalls(app, [call("gone", 1), call("gone", 2)]);
    expect((await app.inject("/?view=analysis&partial=1")).body).toContain('data-peek="gone"');
    await postCalls(app, Array.from({ length: 5 }, (_, i) => call("stays", 10 + i)));
    const page = (await app.inject("/?view=analysis&partial=1")).body;
    expect(page).not.toContain("gone");
    expect(page).toContain('data-peek="stays"');
    await app.close();
  });
});

describe("the API table of an application that scanners probe", () => {
  it(`lists the ${API_ROWS} busiest APIs and says how many more there are`, async () => {
    const app = await makeApp();
    const busy = Array.from({ length: 30 }, (_, i) => call("web", i, { path: "/" }));
    const probes = Array.from({ length: 120 }, (_, i) => call("web", 100 + i, { path: `/probe-${i}.php`, status: 404 }));
    await postCalls(app, [...busy, ...probes]);
    const page = (await app.inject("/?view=analysis&app=web&partial=1")).body;
    expect(page.match(/<td class="api-name"/g)).toHaveLength(API_ROWS);
    expect(page).toContain(`The ${API_ROWS} busiest of 121 APIs are listed; the other ${121 - API_ROWS} had 1 call each.`);
    expect(page).toContain("The busiest APIs are in the table at the bottom of the page.");
    // everything is still counted: the totals and the rankings use every API
    expect(page).toContain('<div class="label">API calls</div><div class="value">150</div>');
    expect(page).toContain("The top 6 of 121 APIs.");
    await app.close();
  });

  it("an application with fewer APIs lists them all, without the note", async () => {
    const app = await makeApp();
    await postCalls(app, Array.from({ length: 20 }, (_, i) => call("small", i, { path: `/api-${i % 4}` })));
    const page = (await app.inject("/?view=analysis&app=small&partial=1")).body;
    expect(page.match(/<td class="api-name"/g)).toHaveLength(4);
    expect(page).not.toContain("busiest of");
    expect(page).toContain("Every API is in the table at the bottom of the page.");
    await app.close();
  });
});

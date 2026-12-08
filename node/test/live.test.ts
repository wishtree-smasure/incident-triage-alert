/**
 * Silent updates: the parts of a page that its script asks for again carry an ETag and answer
 * "not changed" (304) when nothing happened; answers are compressed; the dashboard is one page
 * holding both views; an alert's page has a live part of its own instead of a meta refresh.
 */

import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bestEncoding, sameEtag } from "../src/app.js";
import { makeApp, postSigned, type TestApp } from "./helpers.js";

const FIRED = "2026-11-20T06:00:00Z";
const calls = (app: string, n = 12) => Array.from({ length: n }, (_, i) => ({ app, method: "GET", path: `/items/${i % 3 === 0 ? "list" : "detail"}`, status: 200, duration_ms: 20 + i, time: `2026-11-20T06:${String(i % 60).padStart(2, "0")}:00Z` }));

let app: TestApp;
let alertId: string;
beforeAll(async () => {
  app = await makeApp();
  alertId = (await postSigned(app, "inhouse-app", { title: "Disk full", service: "billing", severity: "SEV2", fired_at: FIRED })).json().investigation_id;
  expect((await postSigned(app, "inhouse-app", { calls: [...calls("shop"), ...calls("billing")] }, { endpoint: "requests" })).statusCode).toBe(202);
});
afterAll(() => app.close());

describe("not changed: the page is left alone", () => {
  const PARTS = ["/?partial=1", "/?view=analysis&partial=1", "/?view=analysis&app=shop&partial=1", "/?view=analysis&app=shop&range=24h&partial=1"];

  it("every live part has a weak ETag and must be checked again before reuse", async () => {
    for (const url of [...PARTS, `/investigations/${alertId}?partial=1`]) {
      const res = await app.inject(url);
      expect(res.statusCode, url).toBe(200);
      expect(String(res.headers.etag), url).toMatch(/^W\/"[A-Za-z0-9_-]{22}"$/);
      expect(res.headers["cache-control"], url).toBe("private, no-cache");
    }
  });

  it("asking again with that ETag gets an empty 304; the same part twice has the same ETag", async () => {
    for (const url of [...PARTS, `/investigations/${alertId}?partial=1`]) {
      const first = await app.inject(url);
      const again = await app.inject({ url, headers: { "if-none-match": String(first.headers.etag) } });
      expect(again.statusCode, url).toBe(304);
      expect(again.body, url).toBe("");
      expect(again.headers.etag, url).toBe(first.headers.etag);
      expect((await app.inject(url)).headers.etag, url).toBe(first.headers.etag); // nothing random in a part (no nonce, no clock)
    }
  });

  it("different parts have different ETags, and a part changes its ETag when its content does", async () => {
    const etags = await Promise.all(PARTS.map(async (url) => (await app.inject(url)).headers.etag));
    expect(new Set(etags).size).toBe(PARTS.length);

    const other = await makeApp();
    const before = await other.inject("/?partial=1");
    await postSigned(other, "inhouse-app", { title: "Queue is growing", service: "orders", fired_at: FIRED });
    const after = await other.inject({ url: "/?partial=1", headers: { "if-none-match": String(before.headers.etag) } });
    expect(after.statusCode).toBe(200);
    expect(after.headers.etag).not.toBe(before.headers.etag);
    expect(after.body).toContain("Queue is growing");
    await other.close();
  });

  it("whole pages are not labelled: each carries a fresh security nonce", async () => {
    for (const url of ["/", "/?view=analysis", `/investigations/${alertId}`]) {
      const res = await app.inject(url);
      expect(res.headers.etag, url).toBeUndefined();
    }
  });

  it("an ETag matches whether or not a proxy marked it weak, and in a list", () => {
    expect(sameEtag('W/"abc"', 'W/"abc"')).toBe(true);
    expect(sameEtag('"abc"', 'W/"abc"')).toBe(true);
    expect(sameEtag('"x", W/"abc" , "y"', 'W/"abc"')).toBe(true);
    expect(sameEtag('"abd"', 'W/"abc"')).toBe(false);
    expect(sameEtag(undefined, 'W/"abc"')).toBe(false);
  });
});

describe("compressed answers", () => {
  it("Brotli when the browser takes it, else gzip, else plain", () => {
    expect(bestEncoding("gzip, deflate, br, zstd")).toBe("br");
    expect(bestEncoding("gzip, deflate")).toBe("gzip");
    expect(bestEncoding("br;q=0, gzip;q=0.8")).toBe("gzip");
    expect(bestEncoding("identity")).toBeNull();
    expect(bestEncoding(undefined)).toBeNull();
  });

  it("a page comes back much smaller, and unpacks to exactly the plain page", async () => {
    const url = "/?view=analysis&app=shop&partial=1"; // a part: the same text every time
    const plain = await app.inject(url);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.vary).toBe("accept-encoding");

    const br = await app.inject({ url, headers: { "accept-encoding": "gzip, deflate, br" } });
    expect(br.headers["content-encoding"]).toBe("br");
    expect(zlib.brotliDecompressSync(br.rawPayload).toString()).toBe(plain.body);
    expect(br.rawPayload.length).toBeLessThan(plain.rawPayload.length / 4);
    expect(Number(br.headers["content-length"])).toBe(br.rawPayload.length);

    const gz = await app.inject({ url, headers: { "accept-encoding": "gzip" } });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(zlib.gunzipSync(gz.rawPayload).toString()).toBe(plain.body);
    expect(gz.headers.etag).toBe(plain.headers.etag); // the label is of the text, however it is packed
  });

  it("small answers and empty 304s are sent as they are", async () => {
    const health = await app.inject({ url: "/health", headers: { "accept-encoding": "br" } });
    expect(health.headers["content-encoding"]).toBeUndefined();
    expect(health.json()).toEqual({ status: "ok" });
    const etag = String((await app.inject("/?partial=1")).headers.etag);
    const unchanged = await app.inject({ url: "/?partial=1", headers: { "accept-encoding": "br", "if-none-match": etag } });
    expect([unchanged.statusCode, unchanged.headers["content-encoding"], unchanged.body]).toEqual([304, undefined, ""]);
  });
});

describe("one page, two views", () => {
  const region = (page: string, id: string) => new RegExp(`<div id="${id}">([\\s\\S]*?)</div>\\s*</div>`).exec(page)![1].trim();

  it("the Alerts page holds the API analysis view too, hidden and empty until it is asked for", async () => {
    const page = (await app.inject("/")).body;
    expect(page).toContain('<div id="alerts-view" >');
    expect(page).toContain('<div id="analysis-view" hidden>');
    expect(region(page, "analysis-region")).toBe("");
    expect(page).toContain('id="alerts-live"');
    expect(page).toMatch(/<a href="\/" data-view="alerts" class="active">Alerts<\/a>\s*<a href="\/\?view=analysis" data-view="analysis" class="">API analysis<\/a>/);
    expect(page).toMatch(/<p class="sub" data-for-view="analysis" hidden>/);
    expect(page).toMatch(/<p class="sub" data-for-view="alerts" >/);
  });

  it("the API analysis page holds the Alerts view the same way", async () => {
    const page = (await app.inject("/?view=analysis")).body;
    expect(page).toContain('<div id="alerts-view" hidden>');
    expect(page).toContain('<div id="analysis-view" >');
    expect(page).not.toContain('id="alerts-live"');
    expect(page).toContain('class="table-wrap apps-table"');
    expect(page).toMatch(/<p class="sub" data-for-view="alerts" hidden>/);
    expect(page).toContain('id="filters"'); // the search form is there for when the reader switches
  });

  it("both pages carry the scripts that switch views and fetch parts, each with the nonce", async () => {
    for (const url of ["/", "/?view=analysis"]) {
      const res = await app.inject(url);
      const nonce = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(String(res.headers["content-security-policy"]))![1];
      for (const marker of ["window.Triage = (function", "history.pushState(null", 'Triage.register("alerts"', 'Triage.register("analysis"', "Triage.start();"]) expect(res.body, `${url}: ${marker}`).toContain(marker);
      expect(res.body.match(new RegExp(`<script nonce="${nonce.replace(/[+/=]/g, "\\$&")}">`, "g"))!.length).toBeGreaterThanOrEqual(6);
      expect(res.body).toContain("<noscript><meta http-equiv=\"refresh\""); // without scripts the page still refreshes itself
    }
  });

  it("without the script the tabs are ordinary links that keep the chosen application", async () => {
    const page = (await app.inject("/?app=shop&level=alert&q=disk")).body;
    expect(page).toContain('<a href="/?app=shop" data-view="alerts" class="active">Alerts</a>');
    expect(page).toContain('<a href="/?view=analysis&amp;app=shop" data-view="analysis" class="">API analysis</a>');
  });
});

describe("an alert's page", () => {
  it("has a live part that the page script swaps in, and no meta refresh of its own", async () => {
    const page = (await app.inject(`/investigations/${alertId}`)).body;
    expect(page).toContain(`<div id="inv-region" data-id="${alertId}">`);
    expect(page).toContain('<div id="inv-live" data-state="not_investigated">');
    expect(page).toContain("?partial=1");
    expect(page).toContain('<a href="/">← All alerts</a>');
    expect(page).not.toContain("http-equiv"); // not being investigated: nothing to wait for, with or without scripts
  });

  it("the live part alone is the alert without the page around it", async () => {
    const part = (await app.inject(`/investigations/${alertId}?partial=1`)).body;
    expect(part).toContain('<div id="inv-live" data-state="not_investigated">');
    expect(part).toContain("Disk full");
    expect(part).toContain("Where it breaks");
    for (const outside of ["<html", "<script", "All alerts", "inv-region"]) expect(part, outside).not.toContain(outside);
  });

  it("an unknown alert is a friendly 404 either way", async () => {
    for (const url of ["/investigations/nope", "/investigations/nope?partial=1"]) expect((await app.inject(url)).statusCode, url).toBe(404);
  });
});

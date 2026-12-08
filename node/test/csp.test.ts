/**
 * Content-Security-Policy: every page sends a nonce-based policy, every <script> and <style> carries
 * that request's nonce, and nothing the policy would block (inline handlers, style attributes,
 * outside resources) is left in the pages.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentSecurityPolicy, widgetOriginOf } from "../src/app.js";
import { loadSamples, makeApp, postSigned, type TestApp } from "./helpers.js";

const policyNonce = (header: unknown) => /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(String(header))?.[1];

const WIDGET = "https://wishai-tfv2.onrender.com";

describe("Content-Security-Policy (no chat widget: strictest)", () => {
  let app: TestApp;
  let invId: string;

  beforeAll(async () => {
    app = await makeApp({ chat_widget_url: "" });
    for (const s of loadSamples()) {
      const r = await postSigned(app, s.source_id, s.payload);
      invId ??= r.json().investigation_id;
    }
    // API traffic, so the analysis pages draw their bar charts
    const calls = Array.from({ length: 30 }, (_, i) => ({
      app: "shop", method: "GET", path: i % 3 ? "/products" : "/cart", status: i % 7 ? 200 : 500, duration_ms: 40 + i,
      time: new Date(Date.UTC(2026, 10, 23, i % 24, 0)).toISOString(),
    }));
    expect((await postSigned(app, "inhouse-app", { calls }, { endpoint: "requests" })).statusCode).toBe(202);
  });
  afterAll(() => app.close());

  const pages = () => ["/", "/?partial=1", "/?view=analysis", "/?view=analysis&app=shop", "/?view=analysis&app=shop&range=24h", `/investigations/${invId}`, "/investigations/missing"];

  it("every page has a nonce policy that its own scripts and styles carry", async () => {
    for (const url of pages()) {
      const res = await app.inject(url);
      const header = res.headers["content-security-policy"];
      const nonce = policyNonce(header);
      expect(nonce, url).toBeTruthy();
      expect(header, url).toBe(contentSecurityPolicy(nonce!));
      const tags = res.body.match(/<(script|style)\b[^>]*>/g) ?? [];
      for (const tag of tags) expect(tag, `${url}: ${tag}`).toContain(`nonce="${nonce}"`);
      if (!url.includes("partial")) expect(tags.length, url).toBeGreaterThanOrEqual(2); // the stylesheet and the copy-button script
    }
  });

  it("pages contain nothing the policy would block", async () => {
    for (const url of pages()) {
      const body = (await app.inject(url)).body;
      expect(body, url).not.toMatch(/\sstyle="/); // style attributes: use the w-N / h-N classes
      expect(body, url).not.toMatch(/\son[a-z]+="/); // inline event handlers
      expect(body, url).not.toMatch(/(src|href)="(https?:)?\/\//); // outside scripts, styles, images
      expect(body, url).not.toMatch(/javascript:/);
      expect(body, url).not.toContain(WIDGET);
    }
  });

  it("bar charts and the progress bar use size classes that the stylesheet defines", async () => {
    const page = (await app.inject("/?view=analysis&app=shop")).body;
    const classes = [...page.matchAll(/class="bar (h-\d+) (dl-\d+)"/g)];
    expect(classes.length).toBe(24);
    for (const c of new Set(classes.map((m) => m[1]))) expect(page).toContain(`.${c} { height: ${c.slice(2)}%; }`);
    // dl-N: the left-to-right stagger of the entrance animation, also a class and not a style attribute
    for (const c of new Set(classes.map((m) => m[2]))) expect(page).toContain(`.${c} { animation-delay: ${Number(c.slice(3)) * 12}ms; }`);
    expect(page).toContain(".w-37 { width: 37%; }");
  });

  it("the traffic charts are SVG with classes only, and the live update returns just that part of the page", async () => {
    const page = (await app.inject("/?view=analysis&app=shop")).body;
    expect(page).toContain('<svg viewBox="0 0 1040 170"');
    expect(page).not.toMatch(/<(svg|path|circle|line|text|g)\b[^>]*\sstyle=/);
    const part = await app.inject("/?view=analysis&app=shop&partial=1");
    expect(part.body).not.toContain("<html");
    expect(part.body).toContain("Traffic over time");
    expect(policyNonce(part.headers["content-security-policy"])).toBeTruthy();
  });

  it("the nonce is new on every request", async () => {
    const a = policyNonce((await app.inject("/")).headers["content-security-policy"]);
    const b = policyNonce((await app.inject("/")).headers["content-security-policy"]);
    expect(a).not.toBe(b);
    expect(Buffer.from(a!, "base64")).toHaveLength(16);
  });

  it("JSON responses and errors get a policy that allows nothing", async () => {
    const strict = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'";
    expect((await app.inject("/health")).headers["content-security-policy"]).toBe(strict);
    expect((await app.inject({ method: "POST", url: "/hooks/nope", payload: "{}" })).headers["content-security-policy"]).toBe(strict);
  });

  it("the policy forbids framing, plugins' base tags and posting forms elsewhere", () => {
    const p = contentSecurityPolicy("abc");
    for (const d of ["default-src 'none'", "script-src 'nonce-abc'", "style-src 'nonce-abc'", "connect-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"]) {
      expect(p).toContain(d);
    }
    expect(p).not.toContain("unsafe-inline");
    expect(p).not.toContain("unsafe-eval");
  });
});

describe("Content-Security-Policy with the WishAI chat widget (the default)", () => {
  let app: TestApp;
  beforeAll(async () => (app = await makeApp()));
  afterAll(() => app.close());

  it("loads the widget script with the page's nonce and allows only its host", async () => {
    const res = await app.inject("/");
    const header = String(res.headers["content-security-policy"]);
    const nonce = policyNonce(header)!;
    expect(res.body).toContain(`<script nonce="${nonce}" src="${WIDGET}/widget.js" defer></script>`);
    expect(header).toContain(`script-src 'nonce-${nonce}' ${WIDGET};`); // its script
    expect(header).toContain(`connect-src 'self' ${WIDGET};`); // its API calls
    expect(header).toContain("style-src 'self' 'unsafe-inline';"); // its shadow-DOM <style> and style attributes
    expect(header).not.toContain("unsafe-eval");
    expect(header).toBe(contentSecurityPolicy(nonce, WIDGET));
    // every other script still needs the nonce
    for (const tag of res.body.match(/<script\b[^>]*>/g)!) expect(tag).toContain(`nonce="${nonce}"`);
  });

  it("only a valid http(s) URL turns the widget on", () => {
    expect(widgetOriginOf(`${WIDGET}/widget.js`)).toBe(WIDGET);
    expect(widgetOriginOf("")).toBeNull();
    expect(widgetOriginOf("javascript:alert(1)")).toBeNull();
    expect(widgetOriginOf("not a url")).toBeNull();
  });

  it("a bad CHAT_WIDGET_URL adds no widget and keeps the strict policy", async () => {
    const bad = await makeApp({ chat_widget_url: "javascript:alert(1)" });
    const res = await bad.inject("/");
    expect(res.body).not.toContain("javascript:");
    expect(String(res.headers["content-security-policy"])).toMatch(/style-src 'nonce-/);
    await bad.close();
  });
});

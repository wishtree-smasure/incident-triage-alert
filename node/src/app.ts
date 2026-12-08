/** Fastify app: receives signed alerts and API-call logs, and serves the dashboard. */

import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import nunjucks from "nunjucks";
import type { LlmClient } from "./agent/llm.js";
import { InvestigationRunner } from "./agent/runner.js";
import { analyzeApp, byHealthThenCalls, openAlerts, overviewRow, type AppAnalysis, type OverviewRow } from "./analysis.js";
import { AzureWatcher } from "./azurewatch.js";
import { previewView, RANGES, rangeKey, rankedApis, sparkline, statusBar, timelineView, type TimelineView } from "./charts.js";
import { azureLogsClient } from "./connectors/azure.js";
import * as dashboard from "./dashboard.js";
import { openDatabase, type Database } from "./db.js";
import { DedupCache, fingerprint } from "./dedup.js";
import * as demo from "./demo.js";
import { local, zone } from "./localtime.js";
import { codeLocation } from "./location.js";
import { ApiCallBatchSchema, Investigation, type ApiCall, type NormalizedAlert } from "./models.js";
import { normalize, NormalizationError } from "./normalizers/index.js";
import { loadPlaybook, suggest, type Rule } from "./playbook.js";
import { comma, fixed, pad2, percent } from "./pyformat.js";
import { loadRegistry, type Registry, type Source } from "./registry.js";
import { isValidSignature } from "./security.js";
import { loadDotenv, loadSettings, NODE_ROOT, PROJECT_ROOT, type Settings } from "./settings.js";
import { InvestigationStore, MAX_ITEMS } from "./store.js";
import { TrafficStore } from "./traffic.js";
import { SAMPLE_APPS } from "./trafficgen.js";

export interface AppState {
  settings: Settings;
  registry: Registry;
  playbook: Rule[];
  db: Database | null;
  dedup: DedupCache;
  store: InvestigationStore;
  traffic: TrafficStore;
  runner: InvestigationRunner;
  /** Takes one alert in: merges a repeat into the open alert, or starts a new investigation. */
  ingest: (source: Source, alert: NormalizedAlert) => Promise<IngestResult>;
  /** The Azure demo poller (AZURE_DEMO=true), once the server is listening. */
  azure: AzureWatcher | null;
}

export interface IngestResult {
  investigation_id: string;
  deduplicated: boolean;
  dedup_count: number;
}

declare module "fastify" {
  interface FastifyInstance {
    state: AppState;
  }
}

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

/** The body as text; bytes that are not valid UTF-8 make it unusable (422), as in the Python app. */
function jsonBody(body: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
}

/** Rows in an application's "APIs by number of calls" table; the rest are counted in a note under it. */
export const API_ROWS = 50;

// ---- smaller answers
const MIN_COMPRESS = 1024; // characters; below this the saving is not worth the work
const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

/** What the browser accepts that we can send: Brotli if it can, else gzip, else nothing. */
export function bestEncoding(acceptEncoding: string | string[] | undefined): "br" | "gzip" | null {
  const accepted = String(acceptEncoding ?? "").toLowerCase().split(",").map((part) => part.trim().split(";"));
  const allows = (name: string) => accepted.some(([n, q]) => n === name && !/^\s*q=0(\.0*)?$/.test(q ?? ""));
  return allows("br") ? "br" : allows("gzip") ? "gzip" : null;
}

function compress(text: string, encoding: "br" | "gzip"): Promise<Buffer> {
  // Fast settings: this runs on every answer, and they already take off about 90%.
  if (encoding === "gzip") return gzip(text, { level: 6 });
  return brotli(text, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(text) } });
}

/** Does the browser's If-None-Match name this ETag? (Proxies may add or drop the weak "W/" mark.) */
export function sameEtag(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  const strip = (tag: string) => tag.trim().replace(/^W\//, "");
  return String(ifNoneMatch ?? "").split(",").some((tag) => strip(tag) === strip(etag));
}

const pad = (n: number) => String(n).padStart(2, "0");
// Shown on the local clock (see localtime.ts); `iso` stays UTC for the machine-readable datetime attribute.
const hms = (d: Date) => { const l = local(d); return `${pad(l.getUTCHours())}:${pad(l.getUTCMinutes())}:${pad(l.getUTCSeconds())}`; };
const ymd = (d: Date) => { const l = local(d); return `${l.getUTCFullYear()}-${pad(l.getUTCMonth() + 1)}-${pad(l.getUTCDate())}`; };

export function makeTemplates(): nunjucks.Environment {
  const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(path.join(NODE_ROOT, "views")), { autoescape: true });
  env.addGlobal("tz", zone.label);
  env.addFilter("iso", (d: Date) => d.toISOString());
  env.addFilter("hms", (d: Date) => hms(d));
  env.addFilter("ymdhms", (d: Date) => `${ymd(d)} ${hms(d)}`);
  env.addFilter("comma", (n: number, digits = 0) => comma(n, digits));
  env.addFilter("fixed", (n: number, digits = 1) => fixed(n, digits));
  env.addFilter("percent", (n: number, digits = 1) => percent(n, digits));
  env.addFilter("pad2", (n: number) => pad2(n));
  env.addFilter("json", (value: unknown) => JSON.stringify(value)); // escaped like any other text when printed
  env.addFilter("pretty", (text: string) => {
    try {
      return JSON.stringify(JSON.parse(text), null, 2); // a tool result, laid out for reading
    } catch {
      return text; // cut off mid-way (long results), so not valid JSON: show as is
    }
  });
  env.addGlobal("code_location", codeLocation);
  return env;
}

/**
 * The pages' Content-Security-Policy. With a nonce: scripts and styles only from nonce-tagged
 * elements, fetch only to this app (the live alert list), forms only to this app. Without one
 * (JSON and other non-HTML responses): nothing at all.
 *
 * `widgetOrigin` (the chat widget's host) may also serve scripts and answer fetches. The widget
 * styles itself with a <style> in its shadow DOM and style attributes, which cannot carry our nonce
 * (and a nonce makes browsers ignore 'unsafe-inline'), so with a widget styles are 'self' 'unsafe-inline'.
 * Scripts stay nonce-only: injected markup still cannot run code.
 */
export function contentSecurityPolicy(nonce: string | null, widgetOrigin: string | null = null): string {
  const extra = widgetOrigin ? ` ${widgetOrigin}` : "";
  const directives = nonce
    ? [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'${extra}`,
        widgetOrigin ? "style-src 'self' 'unsafe-inline'" : `style-src 'nonce-${nonce}'`,
        "img-src 'self' data:",
        `connect-src 'self'${extra}`,
        "form-action 'self'",
      ]
    : ["default-src 'none'"];
  return [...directives, "base-uri 'none'", "frame-ancestors 'none'", "object-src 'none'"].join("; ");
}

/** The origin of the chat widget's script URL, or null when there is no (valid https/http) widget. */
export function widgetOriginOf(url: string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

export interface CreateAppOptions {
  settings?: Settings;
  registry?: Registry;
  logger?: boolean;
  /** The LLM for investigations (tests pass a scripted one); default: Claude if credentials are set. */
  llm?: LlmClient | null;
}

export async function createApp(opts: CreateAppOptions = {}): Promise<FastifyInstance> {
  loadDotenv(); // makes SRC_*_SECRET available to the registry
  const settings = opts.settings ?? loadSettings();
  const registry = opts.registry ?? loadRegistry(settings.sources_path);
  const playbook = loadPlaybook(settings.playbook_path);
  const db = await openDatabase(settings.database_url, PROJECT_ROOT);
  const store = await new InvestigationStore(db).load();
  const state: AppState = {
    settings,
    registry,
    playbook,
    db,
    dedup: await new DedupCache(settings.dedup_ttl_min, undefined, db).load(),
    store,
    traffic: await new TrafficStore(undefined, db).load(),
    runner: InvestigationRunner.create({ store, registry, settings, llm: opts.llm }),
    ingest,
    azure: null,
  };

  /** Alerts from a webhook and from the Azure poller both come in here. */
  async function ingest(source: Source, alert: NormalizedAlert): Promise<IngestResult> {
    // Same alert still open (or seen in the last few minutes)? Count it on that investigation.
    const stateOf = (id: string) => {
      const inv = state.store.get(id);
      if (!inv) return null; // no longer kept: start a new one
      return inv.isOpen ? "open" : "closed";
    };
    const newId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const [invId, count, duplicate] = await state.dedup.check(fingerprint(alert), newId, stateOf);

    if (duplicate) {
      const existing = state.store.get(invId);
      if (existing) {
        existing.dedup_count = count;
        await state.store.save(existing);
      }
    } else {
      const inv = new Investigation({
        id: invId,
        source_id: source.id,
        service: alert.service,
        alert,
        suggestion: suggest(alert, playbook),
      });
      await state.store.add(inv);
      await state.runner.submit(inv); // the AI investigation runs in the background
    }
    return { investigation_id: invId, deduplicated: duplicate, dedup_count: count };
  }

  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 20 * 1024 * 1024 });
  app.decorate("state", state);
  const templates = makeTemplates();
  templates.addGlobal("ai_status", (inv: Investigation) => state.runner.statusOf(inv));
  // Content-Security-Policy: every page's one <style> and its <script>s carry a fresh nonce; nothing
  // else may run or style the page (no inline handlers or style attributes, no outside resources).
  const widgetOrigin = widgetOriginOf(settings.chat_widget_url);
  const chatWidgetUrl = widgetOrigin ? settings.chat_widget_url : "";
  /**
   * `live`: a part of a page that its script asks for again every few seconds. It gets an ETag, so
   * when nothing has changed the answer is an empty 304 and the page is left exactly as it is.
   */
  const render = (reply: FastifyReply, name: string, context: object, status = 200, live = false) => {
    const nonce = crypto.randomBytes(16).toString("base64");
    const html = templates.render(name, { ...context, csp_nonce: nonce, chat_widget_url: chatWidgetUrl });
    reply.code(status).type("text/html; charset=utf-8").header("content-security-policy", contentSecurityPolicy(nonce, widgetOrigin));
    if (live) {
      // Weak ("W/"): the same text may be sent compressed in different ways.
      const etag = `W/"${crypto.createHash("sha1").update(html).digest("base64url").slice(0, 22)}"`;
      reply.header("etag", etag).header("cache-control", "private, no-cache");
      if (sameEtag(reply.request.headers["if-none-match"], etag)) return reply.code(304).send();
    }
    return reply.send(html);
  };
  // Everything else (JSON, errors) gets the strictest policy: it never needs to run or load anything.
  app.addHook("onSend", async (_req, reply, payload) => {
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", contentSecurityPolicy(null));
    return payload;
  });
  // Pages are mostly repeated markup and chart coordinates: compressed they are about a tenth of the size.
  app.addHook("onSend", async (req, reply, payload) => {
    if (typeof payload !== "string" || payload.length < MIN_COMPRESS || reply.hasHeader("content-encoding")) return payload;
    reply.header("vary", "accept-encoding");
    const encoding = bestEncoding(req.headers["accept-encoding"]);
    if (!encoding) return payload;
    reply.header("content-encoding", encoding).removeHeader("content-length");
    return compress(payload, encoding);
  });

  // Keep the raw body: the signature is computed over the exact bytes that were sent.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.setErrorHandler((error: Error & { statusCode?: number }, _req, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) app.log.error(error);
    reply.code(status).send({ detail: status >= 500 ? "internal error" : error.message });
  });

  /** The checks every incoming request must pass: known source (404), correct signature (401). */
  function verifiedBody(req: FastifyRequest<{ Params: { sourceId: string } }>): [Source, Buffer] {
    const source = registry.get(req.params.sourceId);
    if (!source) throw new HttpError(404, "unknown source");
    // A source the app polls itself has no secret: nothing may be posted to it.
    if (!registry.acceptsWebhooks(source.id)) throw new HttpError(403, "this source does not accept webhooks");
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const signature = req.headers["x-signature"];
    if (!isValidSignature(registry.secretFor(source.id), body, Array.isArray(signature) ? signature[0] : signature)) {
      throw new HttpError(401, "invalid or missing signature");
    }
    return [source, body];
  }

  app.get("/health", async () => ({ status: "ok" }));

  // HIDE_SAMPLE_APPS: the sample applications stay saved, but neither tab lists them.
  const hidden = (appName: string) => settings.hide_sample_apps && SAMPLE_APPS.has(appName);

  // Analysis results are kept per application and reused until that application's calls or alerts
  // change: Node runs requests on one thread, so recomputing on every page view would hold up incoming alerts.
  interface AppCache {
    version: number; // the traffic store's version of this application's calls
    alertsKey: string; // its alerts and their state
    row: OverviewRow;
    analysis: AppAnalysis | null; // worked out when its page is first opened
    // The charts end at "now", so they are drawn again once a minute even without new calls.
    minute: number;
    trend: ReturnType<typeof sparkline>; // the small line in the table
    preview: ReturnType<typeof previewView>; // the bigger chart that opens when it is clicked
    timelines: Map<string, TimelineView | null>; // by range
  }
  const appCache = new Map<string, AppCache>();
  function cachedApp(appName: string, alerts: Investigation[]): AppCache {
    const calls = state.traffic.forApp(appName);
    const version = state.traffic.versionOf(appName);
    const alertsKey = alerts.filter((a) => a.service === appName).map((a) => `${a.id}:${a.status}:${a.severity}`).join(",");
    let entry = appCache.get(appName);
    if (!entry || entry.version !== version || entry.alertsKey !== alertsKey) {
      entry = { version, alertsKey, row: overviewRow(appName, calls, alerts), analysis: null, minute: -1, trend: null, preview: null, timelines: new Map() };
      appCache.set(appName, entry);
    }
    const minute = Math.floor(Date.now() / 60_000);
    if (entry.minute !== minute) {
      entry.minute = minute;
      entry.trend = sparkline(calls);
      entry.preview = previewView(calls);
      entry.timelines.clear();
    }
    return entry;
  }
  /** Every application with API calls that is shown, by name, with its cached results. */
  function analysisFor(alerts: Investigation[]): Map<string, AppCache> {
    const names = state.traffic.apps().filter((name) => !hidden(name));
    for (const name of appCache.keys()) if (!names.includes(name)) appCache.delete(name);
    return new Map(names.map((name) => [name, cachedApp(name, alerts)]));
  }

  app.get<{ Querystring: Record<string, string | undefined> }>("/", async (req, reply) => {
    const qs = req.query;
    const filters: dashboard.Filters = {
      view: qs.view === "analysis" ? "analysis" : null,
      app: qs.app || null,
      source: qs.source || null,
      level: qs.level === "alert" || qs.level === "warning" ? qs.level : null,
      q: qs.q || null,
      range: qs.range && qs.range in RANGES ? qs.range : null,
    };
    const alerts = state.store.newestFirst().filter((i) => !hidden(i.service));
    const context: Record<string, unknown> = dashboard.build(alerts, registry, filters);
    const partial = ["1", "true", "yes", "on"].includes(String(qs.partial ?? "").toLowerCase());
    if (partial && filters.view === null) {
      // Just the live part of the Alerts view: the page script swaps it in without a reload.
      return render(reply, "_alerts.html", context, 200, true);
    }
    context.azure = state.azure?.status ?? null;
    if (filters.view === "analysis") {
      const apps = analysisFor(alerts);
      context.traffic_apps = [...apps.keys()];
      context.app_rows = [...apps.values()].map((e) => ({ ...e.row, trend: e.trend, preview: e.preview })).sort(byHealthThenCalls);
      // Applications with alerts but no API calls yet: listed too, so none look missing.
      context.quiet_apps = [...new Set(alerts.map((i) => i.service))]
        .filter((name) => !apps.has(name))
        .sort()
        .map((name) => {
          const [n, sev1] = openAlerts(alerts, name);
          return { app: name, open_alerts: n, show_stoppers: sev1 };
        });
      context.analysis = null;
      const entry = filters.app ? apps.get(filters.app) : undefined;
      if (filters.app && entry) {
        const calls = state.traffic.forApp(filters.app);
        entry.analysis ??= analyzeApp(filters.app, calls, alerts);
        context.analysis = entry.analysis;
        // An application that scanners probe can have thousands of one-call "APIs": list the busiest.
        const listed = entry.analysis.apis.slice(0, API_ROWS);
        context.api_rows = listed;
        context.apis_not_listed = entry.analysis.apis.length - listed.length;
        context.status_bar = statusBar(entry.analysis.status_groups);
        context.ranked = rankedApis(entry.analysis.apis);
        // Traffic over time, with its spikes, for the chosen range (1 h, 6 h or 24 h).
        const range = rangeKey(filters.range);
        if (!entry.timelines.has(range)) entry.timelines.set(range, timelineView(calls, range));
        context.timeline = entry.timelines.get(range);
        context.ranges = Object.entries(RANGES).map(([key, r]) => ({ key, label: r.label, active: key === range }));
        context.from_azure = state.azure?.status.apps.includes(filters.app) ?? false;
      }
      // Like the Alerts view, the analysis updates in place: the page script fetches just this part.
      if (partial) return render(reply, "_analysis.html", context, 200, true);
    }
    // Both views update themselves with a script (and a <noscript> refresh as the fallback). The page holds
    // both; the one that was not asked for stays empty until the reader switches to it.
    return render(reply, "index.html", context);
  });

  app.get<{ Params: { id: string }; Querystring: { partial?: string } }>("/investigations/:id", async (req, reply) => {
    const inv = state.store.get(req.params.id);
    if (!inv) {
      // A friendly page, not raw JSON: usually an old link from before a restart.
      return render(reply, "not_found.html", { investigation_id: req.params.id, kept: MAX_ITEMS, saved: db !== null }, 404);
    }
    // While the AI investigation is queued or running, the page script fetches just the live part
    // (?partial=1) every few seconds and swaps it in: progress and trace update without a reload.
    const context = { inv, ai: state.runner.statusOf(inv), source_name: registry.nameOf(inv.source_id) };
    const partial = ["1", "true", "yes", "on"].includes(String(req.query.partial ?? "").toLowerCase());
    return partial ? render(reply, "_investigation.html", context, 200, true) : render(reply, "investigation.html", context);
  });

  // "Investigate with AI" on the alert page: e.g. alerts from before the agent was on, or below AGENT_MIN_SEVERITY.
  app.post<{ Params: { id: string } }>("/investigations/:id/investigate", async (req, reply) => {
    const inv = state.store.get(req.params.id);
    if (!inv) throw new HttpError(404, "investigation not found");
    if (!state.runner.enabled) throw new HttpError(409, "AI investigation is off");
    await state.runner.submit(inv, { manual: true });
    return reply.redirect(`/investigations/${inv.id}`, 303);
  });

  app.post<{ Params: { sourceId: string } }>("/hooks/:sourceId", async (req, reply) => {
    // 1-2. Known source and correct signature?
    const [source, body] = verifiedBody(req);

    // 3. Convert the vendor payload to our common shape.
    let alert;
    try {
      alert = normalize(source, jsonBody(body));
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof TypeError || e instanceof NormalizationError) throw new HttpError(422, e.message);
      throw e;
    }

    // 4-5. De-duplicate and store it, then answer right away; the investigation runs in the background.
    return reply.code(202).send(await ingest(source, alert));
  });

  app.post<{ Params: { sourceId: string } }>("/requests/:sourceId", async (req, reply) => {
    // A batch of API calls from an application's access log: {"calls": [...]}.
    const [, body] = verifiedBody(req);
    let parsed;
    try {
      parsed = ApiCallBatchSchema.safeParse(jsonBody(body));
    } catch {
      throw new HttpError(422, "bad API call batch: not JSON");
    }
    if (!parsed.success) throw new HttpError(422, `bad API call batch: ${parsed.error.issues.length} problem(s)`);
    await state.traffic.add(parsed.data.calls);
    return reply.code(202).send({ accepted: parsed.data.calls.length });
  });

  // Webhook URLs only take POST.
  for (const url of ["/hooks/:sourceId", "/requests/:sourceId"]) {
    app.get(url, async (_req, reply) => reply.code(405).header("allow", "POST").send({ detail: "Method Not Allowed" }));
  }

  let stopDemo: (() => void) | null = null;
  let stopAzure: (() => void) | null = null;
  app.addHook("onClose", async () => {
    stopDemo?.();
    stopAzure?.();
    await db?.close();
  });
  if (settings.azure_demo) {
    // The Azure demo workspace has nobody to send alerts: poll it for request logs and spikes.
    const source = [...registry.sources.values()].find((s) => s.connector === "azure_logs");
    app.addHook("onListen", async () => {
      if (!source) return app.log.warn("AZURE_DEMO is on, but config/sources.yaml has no source with connector: azure_logs");
      state.azure = new AzureWatcher({
        client: azureLogsClient(settings),
        source,
        traffic: state.traffic,
        ingest,
        backfillHours: settings.azure_backfill_hours,
        log: (message) => app.log.warn(message),
      });
      stopAzure = state.azure.start(settings.azure_poll_sec);
    });
  }
  // With the sample applications hidden there is no point in running the sample shop: its alerts would
  // take up saved-alert slots and AI investigations without ever being shown.
  if (settings.demo_mode && settings.hide_sample_apps) app.log.warn("DEMO_MODE is on, but HIDE_SAMPLE_APPS hides what it produces: the sample shop is not started");
  if (settings.demo_mode && !settings.hide_sample_apps) {
    app.addHook("onListen", async () => {
      stopDemo = demo.start(state, `http://127.0.0.1:${(app.server.address() as { port: number }).port}`);
    });
  }
  return app;
}

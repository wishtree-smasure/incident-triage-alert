/**
 * The investigation agent with a scripted LLM (no API calls): the loop, its caps, the verdict
 * checks, the trace, the runner and the acceptance criteria that need no real model.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { AnthropicLlm, costOf, type LlmClient, type TurnRequest } from "../src/agent/llm.js";
import { investigate } from "../src/agent/loop.js";
import { InvestigationRunner, agentActive } from "../src/agent/runner.js";
import { MockConnector } from "../src/connectors/mock.js";
import { Investigation, VerdictSchema } from "../src/models.js";
import { normalize } from "../src/normalizers/index.js";
import { loadSettings } from "../src/settings.js";
import { InvestigationStore } from "../src/store.js";
import { loadSamples, makeApp, postSigned, ROOT, testRegistry } from "./helpers.js";

// ---------------------------------------------------------------- a scripted model

type Block = Record<string, unknown>;
let ids = 0;
const use = (name: string, input: unknown): Block => ({ type: "tool_use", id: `toolu_${++ids}`, name, input });
const thinking = (text: string): Block => ({ type: "thinking", thinking: text, signature: "sig" });
const text = (t: string): Block => ({ type: "text", text: t });

function message(content: Block[], stop_reason = "tool_use", model = "claude-opus-5-5"): Anthropic.Beta.BetaMessage {
  return {
    id: `msg_${++ids}`, type: "message", role: "assistant", model, content, stop_reason, stop_sequence: null, stop_details: null,
    usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 3000 },
  } as unknown as Anthropic.Beta.BetaMessage;
}

/** Plays back one turn per call; each turn may look at the request (e.g. to read tc ids). Records every request. */
class ScriptedLlm implements LlmClient {
  readonly model = "claude-opus-5-5";
  readonly requests: TurnRequest[] = [];
  constructor(private readonly turns: ((req: TurnRequest) => Anthropic.Beta.BetaMessage | Promise<Anthropic.Beta.BetaMessage>)[]) {}
  async createTurn(req: TurnRequest) {
    this.requests.push(JSON.parse(JSON.stringify(req)));
    const turn = this.turns[Math.min(this.requests.length - 1, this.turns.length - 1)];
    return turn(req);
  }
}

const VERDICT = {
  status: "concluded", severity: "SEV2", category: "deployment",
  summary: "Deploy v2.14.0 broke the saved-card path in PaymentClient.", root_cause: "Deploy v2.14.0 dereferences a null payment method.",
  confidence: "high",
  evidence: [
    { claim: "v2.14.0 was deployed 12 minutes before the alert", tool_call_id: "tc_1", source_link: null },
    { claim: "NullPointerException in PaymentClient.authorize since the deploy", tool_call_id: "tc_2", source_link: null },
  ],
  ruled_out: ["Infrastructure: CPU flat"], blast_radius: { services: ["checkout-api"], user_impact: "Saved-card checkouts fail" },
  next_checks: ["Roll back to v2.13.2"],
};
const CHANGES = { service: "checkout-api", hours: null };
const LOGS = { service: "checkout-api", query: "NullPointerException", start: null, end: null, limit: null };

const registry = testRegistry();
function alertInvestigation(sampleIndex = 0): Investigation {
  const sample = loadSamples()[sampleIndex];
  const alert = normalize(registry.get(sample.source_id)!, sample.payload);
  return new Investigation({ id: "inv1", source_id: sample.source_id, service: alert.service, alert });
}
function run(llm: LlmClient, opts: { maxToolCalls?: number; maxSeconds?: number; now?: () => number; inv?: Investigation } = {}) {
  const inv = opts.inv ?? alertInvestigation();
  const source = registry.get(inv.source_id)!;
  return investigate(inv, {
    llm, connector: new MockConnector(source.scenario!, inv.alert.fired_at), sourceName: registry.nameOf(source.id),
    maxToolCalls: opts.maxToolCalls ?? 10, maxSeconds: opts.maxSeconds ?? 180, now: opts.now,
  }).then((verdict) => ({ verdict, inv }));
}

// ---------------------------------------------------------------- the loop

describe("investigation loop", () => {
  it("runs tools, then accepts a verdict that cites them", async () => {
    const llm = new ScriptedLlm([
      () => message([thinking("Check recent changes and the errors."), use("get_recent_changes", CHANGES), use("query_logs", LOGS)]),
      () => message([use("submit_verdict", VERDICT)]),
    ]);
    const { verdict, inv } = await run(llm);
    expect(verdict.status).toBe("concluded");
    expect(verdict.root_cause).toContain("v2.14.0");
    expect([verdict.tool_calls_used, verdict.tokens_used]).toEqual([2, 2 * 4200]);
    expect(verdict.est_cost_usd).toBeCloseTo(2 * costOf("claude-opus-5-5", { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 3000 }), 4);
    expect(inv.trace.map((t) => [t.id, t.tool])).toEqual([["tc_1", "get_recent_changes"], ["tc_2", "query_logs"], ["verdict", "submit_verdict"]]);
    expect(inv.trace[0].note).toContain("Check recent changes");
    expect(inv.trace[0].tokens).toBe(4200);
    expect(inv.trace[1].tokens).toBe(0); // a turn's tokens count once
    expect(inv.trace[1].result_summary).toContain("NullPointerException");
  });

  it("sends tool results back in one user message, with the tc ids, and never edits earlier messages", async () => {
    const llm = new ScriptedLlm([
      () => message([use("get_recent_changes", CHANGES), use("query_logs", LOGS)]),
      () => message([use("top_errors", { service: "checkout-api", start: null, end: null, limit: null })]),
      () => message([use("submit_verdict", VERDICT)]),
    ]);
    await run(llm);
    const [r1, r2, r3] = llm.requests;
    const results = r2.messages[2].content as any[];
    expect(results.map((b) => b.type)).toEqual(["tool_result", "tool_result"]);
    expect(JSON.parse(results[0].content).tool_call_id).toBe("tc_1");
    // Append-only: each request starts with the whole previous one, byte for byte.
    expect(r2.messages.slice(0, r1.messages.length)).toEqual(r1.messages);
    expect(r3.messages.slice(0, r2.messages.length)).toEqual(r2.messages);
    // The same system prompt and tools every turn (the cached prefix), and no forced tool choice.
    expect(new Set(llm.requests.map((r) => JSON.stringify([r.system, r.tools]))).size).toBe(1);
    expect(llm.requests.every((r) => !("tool_choice" in r))).toBe(true);
  });

  it("rejects a verdict that cites a tool call that did not happen, then accepts the fixed one", async () => {
    const llm = new ScriptedLlm([
      () => message([use("get_recent_changes", CHANGES)]),
      () => message([use("submit_verdict", { ...VERDICT, evidence: [VERDICT.evidence[0], { ...VERDICT.evidence[1], tool_call_id: "tc_9" }] })]),
      () => message([use("submit_verdict", { ...VERDICT, evidence: [VERDICT.evidence[0]] })]),
    ]);
    const { verdict, inv } = await run(llm);
    expect(verdict.status).toBe("concluded");
    const rejected = inv.trace.find((t) => t.result_summary.startsWith("rejected"))!;
    expect(rejected.result_summary).toContain("tc_9");
    expect(JSON.stringify(llm.requests[2].messages.at(-1))).toContain("verdict rejected");
  });

  it("a concluded verdict without evidence is rejected", async () => {
    const llm = new ScriptedLlm([
      () => message([use("submit_verdict", { ...VERDICT, evidence: [] })]),
      () => message([use("submit_verdict", { ...VERDICT, status: "inconclusive", evidence: [], root_cause: "Insufficient evidence" })]),
    ]);
    const { verdict } = await run(llm);
    expect(verdict.status).toBe("inconclusive");
    expect(JSON.stringify(llm.requests[1].messages.at(-1))).toContain("needs at least one evidence item");
  });

  it("acceptance 7: MAX_TOOL_CALLS=2 gives an inconclusive verdict, no crash", async () => {
    const llm = new ScriptedLlm([
      () => message([use("get_recent_changes", CHANGES), use("query_logs", LOGS), use("top_errors", { service: "checkout-api", start: null, end: null, limit: null })]),
      () => message([use("submit_verdict", { ...VERDICT, evidence: [VERDICT.evidence[0]] })]), // claims "concluded"
    ]);
    const { verdict, inv } = await run(llm, { maxToolCalls: 2 });
    expect(verdict.status).toBe("inconclusive"); // a cap was hit: inconclusive whatever the model says
    expect(verdict.tool_calls_used).toBe(2);
    expect(verdict.summary).toContain("cap of 2 tool calls");
    expect(inv.trace.filter((t) => t.id.startsWith("tc_"))).toHaveLength(2); // the third call never ran
    const lastUser = JSON.stringify(llm.requests[1].messages.at(-1));
    expect(lastUser).toContain("not run: the tool-call budget is used up");
    expect(lastUser).toContain("tool budget of 2 data calls is used up");
  });

  it("stops at the time cap with an inconclusive verdict", async () => {
    let clock = 0;
    const llm = new ScriptedLlm([
      () => {
        clock += 100_000; // each model turn takes 100 s
        return message([use("query_logs", LOGS)]);
      },
    ]);
    const { verdict } = await run(llm, { maxSeconds: 180, now: () => clock });
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.summary).toContain("180-second time cap");
    expect(llm.requests).toHaveLength(2);
  });

  it("a request that times out ends inconclusive", async () => {
    const llm = new ScriptedLlm([() => { throw new Anthropic.APIConnectionTimeoutError(); }]);
    expect((await run(llm)).verdict.status).toBe("inconclusive");
  });

  it("reminds the model to submit, then gives up with an inconclusive verdict", async () => {
    const llm = new ScriptedLlm([() => message([text("I think it is the deploy.")], "end_turn")]);
    const { verdict } = await run(llm);
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.summary).toContain("without submitting a verdict");
    expect(llm.requests).toHaveLength(3); // the first turn + 2 reminders
    expect(JSON.stringify(llm.requests[1].messages.at(-1))).toContain("You have not called submit_verdict");
  });

  it("a refusal or an API error gives a failed verdict, never an exception", async () => {
    const refused = await run(new ScriptedLlm([() => ({ ...message([], "refusal"), stop_details: { type: "refusal", category: "cyber", explanation: null } }) as any]));
    expect(refused.verdict.status).toBe("failed");
    expect(refused.verdict.summary).toContain("declined");
    const broken = await run(new ScriptedLlm([() => { throw new Error("socket hang up"); }]));
    expect(broken.verdict.status).toBe("failed");
    expect(broken.verdict.summary).toContain("socket hang up");
  });

  it("unknown tools and bad arguments come back as errors the model can correct", async () => {
    const llm = new ScriptedLlm([
      () => message([use("delete_database", {}), use("query_logs", { service: "checkout-api" })]),
      () => message([use("submit_verdict", { ...VERDICT, status: "inconclusive", evidence: [] })]),
    ]);
    const { inv } = await run(llm);
    const results = llm.requests[1].messages.at(-1)!.content as any[];
    expect(results.map((r) => r.is_error)).toEqual([true, true]);
    expect(results[0].content).toContain("unknown tool");
    expect(inv.trace[0].result_summary).toContain("invalid arguments");
  });
});

// ---------------------------------------------------------------- acceptance 6: no PII reaches the LLM

it("acceptance 6: seeded emails, IPs and keys in the fixtures never appear in any LLM request", async () => {
  // Every planted secret / personal value in the scenario files and the sample alerts.
  const raw = [path.join(ROOT, "fixtures", "sample_alerts.json"),
    ...fs.readdirSync(path.join(ROOT, "fixtures", "scenarios")).flatMap((d) =>
      fs.readdirSync(path.join(ROOT, "fixtures", "scenarios", d)).map((f) => path.join(ROOT, "fixtures", "scenarios", d, f)))]
    .map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const seeded = new Set([
    ...raw.match(/[\w.+-]+@[\w-]+\.[\w.]+/g)!,
    ...raw.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)!,
    ...raw.match(/AKIA[0-9A-Z]{16}|sk_live_\w+|eyJ[\w-]+\.[\w-]+\.[\w-]+|4111 1111 1111 1111|Spring2026!/g)!,
    ...raw.match(/user=[0-9a-f-]{36}/g)!,
  ]);
  expect(seeded.size).toBeGreaterThan(15);

  // An investigation of every sample alert that calls every tool for every service it mentions.
  const services = ["checkout-api", "orders-service", "reporting-service", "auth-gateway", "billing-service", "notification-service", "sample-shop", "kv-auth-prod"];
  const everything = (svc: string) => [
    use("query_logs", { service: svc, query: "*", start: "2026-11-01T00:00:00Z", end: "2026-12-01T00:00:00Z", limit: 50 }),
    use("top_errors", { service: svc, start: null, end: null, limit: null }),
    use("get_traces", { service: svc, start: null, end: null, status: "any", limit: null }),
    use("get_audit_events", { target: svc, start: "2026-11-01T00:00:00Z", end: null }),
    use("get_recent_changes", { service: svc, hours: 24 }),
  ];
  const outgoing: string[] = [];
  for (let i = 0; i < loadSamples().length; i++) {
    const llm = new ScriptedLlm([
      () => message(services.slice(0, 4).flatMap(everything)),
      () => message(services.slice(4).flatMap(everything)),
      () => message([use("submit_verdict", { ...VERDICT, status: "inconclusive", evidence: [] })]),
    ]);
    await run(llm, { inv: alertInvestigation(i), maxToolCalls: 100 });
    outgoing.push(JSON.stringify(llm.requests));
  }
  const all = outgoing.join("\n");
  expect(all).toContain("<EMAIL>"); // the data really went through
  const leaked = [...seeded].filter((value) => all.includes(value));
  expect(leaked).toEqual([]);
});

// ---------------------------------------------------------------- the runner and the app

describe("runner", () => {
  const settings = (overrides = {}) => loadSettings({ database_url: "", ...overrides }, {});

  it("is on with credentials (auto), and can be forced on or off", () => {
    expect(agentActive(settings(), {})).toBe(false);
    expect(agentActive(settings(), { ANTHROPIC_API_KEY: "x" })).toBe(true);
    expect(agentActive(settings({ agent_enabled: "false" }), { ANTHROPIC_API_KEY: "x" })).toBe(false);
    expect(agentActive(settings({ agent_enabled: "true" }), {})).toBe(true);
  });

  it("with the agent off, alerts stay queued with a note", async () => {
    const store = new InvestigationStore();
    const runner = InvestigationRunner.create({ store, registry, settings: settings(), llm: null });
    const inv = alertInvestigation();
    await runner.submit(inv);
    expect([inv.status, inv.agent_note]).toEqual(["queued", expect.stringContaining("AI investigation is off")]);
  });

  it("keeps to the hourly budget and the concurrency limit", async () => {
    let running = 0;
    let most = 0;
    const llm = new ScriptedLlm([async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 20));
      running--;
      return message([use("submit_verdict", { ...VERDICT, status: "inconclusive", evidence: [] })]);
    }]);
    const store = new InvestigationStore();
    const runner = InvestigationRunner.create({ store, registry, settings: settings({ max_investigations_per_hour: 3, max_concurrent_investigations: 2 }), llm });
    const invs = Array.from({ length: 4 }, (_, i) => Object.assign(alertInvestigation(), { id: `inv${i}` }));
    for (const inv of invs) await runner.submit(inv);
    await runner.idle();
    expect(invs.map((i) => i.status)).toEqual(["inconclusive", "inconclusive", "inconclusive", "queued"]);
    expect(invs[3].agent_note).toContain("3 AI investigations per hour");
    expect(most).toBe(2);
  });

  it("a source without a working connector fails with a note", async () => {
    const realRegistry = { ...registry, get: (id: string) => ({ ...registry.get(id)!, connector: "real" }), nameOf: (id: string) => id } as any;
    const runner = InvestigationRunner.create({ store: new InvestigationStore(), registry: realRegistry, settings: settings(), llm: new ScriptedLlm([]) });
    const inv = alertInvestigation();
    await runner.submit(inv);
    await runner.idle();
    expect(inv.status).toBe("failed");
    expect(inv.agent_note).toContain("not available yet");
  });
});

describe("AI status and progress", () => {
  const settings = (overrides = {}) => loadSettings({ database_url: "", ...overrides }, {});
  it("progress is the share of the tool-call or time limit used, whichever is larger, and never 100% while running", async () => {
    let clock = 1_000_000;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const turns = [
      () => message([use("get_recent_changes", CHANGES), use("query_logs", LOGS), use("top_errors", { service: "checkout-api", start: null, end: null, limit: null })]),
      async () => { await gate; return message([use("submit_verdict", VERDICT)]); },
    ];
    const store = new InvestigationStore();
    const runner = InvestigationRunner.create({ store, registry, settings: settings({ max_tool_calls: 10, max_investigation_sec: 600 }), llm: new ScriptedLlm(turns), now: () => clock });
    const inv = alertInvestigation();
    await runner.submit(inv);
    await new Promise((r) => setTimeout(r, 20)); // first turn done: 3 tool calls
    clock += 60_000;
    let st = runner.statusOf(inv);
    expect(st).toMatchObject({ state: "running", label: "AI 30%", percent: 30, reason: "3 of 10 tool calls, 60 s of 10 min." });
    expect(st.step).toBe("grouping errors done, model is deciding the next step");
    clock += 300_000; // 6 min of 10: time is further along than tool calls
    expect(runner.statusOf(inv).percent).toBe(60);
    clock += 3_600_000;
    expect(runner.statusOf(inv).percent).toBe(99);
    release();
    await runner.idle();
    st = runner.statusOf(inv);
    expect(st).toMatchObject({ state: "done", label: "AI concluded", percent: null, canInvestigate: false });
  });

  it("gives a reason whenever the AI did not investigate", () => {
    const off = InvestigationRunner.create({ store: new InvestigationStore(), registry, settings: settings(), llm: null });
    const on = InvestigationRunner.create({ store: new InvestigationStore(), registry, settings: settings(), llm: new ScriptedLlm([]) });
    const inv = alertInvestigation();
    expect(off.statusOf(inv)).toMatchObject({ state: "not_investigated", canInvestigate: false, reason: expect.stringContaining("AI investigation is off") });
    expect(on.statusOf(inv).reason).toBe("This alert arrived before AI investigation was turned on.");
    inv.agent_note = "Not investigated: the budget of 20 AI investigations per hour is used up (MAX_INVESTIGATIONS_PER_HOUR).";
    expect(on.statusOf(inv).reason).toBe("The budget of 20 AI investigations per hour is used up (MAX_INVESTIGATIONS_PER_HOUR).");
    inv.status = "running";
    expect(on.statusOf(inv).reason).toContain("Interrupted");
    inv.verdict = VerdictSchema.parse({ ...VERDICT, investigation_id: "inv1", status: "inconclusive", evidence: [], summary: "Stopped at the time cap." });
    expect(on.statusOf(inv)).toMatchObject({ label: "AI inconclusive", reason: "The AI could not establish a root cause: Stopped at the time cap.", canInvestigate: true });
  });
});

describe("in the app", () => {
  const llm = () => new ScriptedLlm([
    () => message([thinking("Look at changes first."), use("get_recent_changes", CHANGES), use("query_logs", LOGS)]),
    () => message([use("submit_verdict", { ...VERDICT, severity: "SEV1" })]),
  ]);

  it("a new alert is investigated in the background; the page shows the verdict and the trace", async () => {
    const app = await makeApp({}, llm());
    const id = (await postSigned(app, "datadog-prod", loadSamples()[0].payload)).json().investigation_id;
    await app.state.runner.idle();
    const inv = app.state.store.get(id)!;
    expect(inv.status).toBe("concluded");
    const page = (await app.inject(`/investigations/${id}`)).body;
    for (const t of ["AI verdict: concluded", "Deploy v2.14.0 dereferences a null payment method.", "Investigation trace",
      'id="tc_1"', "get_recent_changes", "Look at changes first.", 'href="#tc_2"', "Roll back to v2.13.2"]) expect(page, t).toContain(t);
    expect(page).not.toContain("Proper fix:"); // the verdict replaces the playbook suggestion
    expect(page).not.toContain('http-equiv="refresh"'); // finished
    // The verdict's severity (SEV1) now drives the dashboard: it is a show stopper.
    expect((await app.inject("/")).body.split("Show stoppers ·")[1]).toContain(inv.alert.title.replace(/&/g, "&amp;"));
    await app.close();
  });

  it("while the agent works, the page shows progress and updates in place", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = new ScriptedLlm([async () => {
      await gate;
      return message([use("submit_verdict", { ...VERDICT, status: "inconclusive", evidence: [] })]);
    }]);
    const app = await makeApp({}, slow);
    const id = (await postSigned(app, "datadog-prod", loadSamples()[0].payload)).json().investigation_id;
    const page = (await app.inject(`/investigations/${id}`)).body;
    expect(page).toContain("AI investigating: 1%"); // nothing used yet: the bar starts at 1%
    expect(page).toContain("model is reading the alert");
    expect(page).toContain("0 of 10 tool calls, 0 s of 3 min.");
    expect(page).toContain('aria-valuenow="1"');
    // The page script fetches the live part every few seconds; the meta refresh is only for browsers without scripts.
    expect(page).toContain('<noscript><meta http-equiv="refresh" content="5"></noscript>');
    expect(page).toContain('<div id="inv-live" data-state="running">');
    const part = (await app.inject(`/investigations/${id}?partial=1`)).body;
    expect(part).toContain("AI investigating: 1%");
    expect(part).not.toContain("<html");
    // the alert list shows it too, with the same percentage
    expect((await app.inject("/?partial=1")).body).toMatch(/class="ai-chip ai-running"[^>]*>AI 1%</);
    release();
    await app.state.runner.idle();
    await app.close();
  });

  it("repeats of an alert that is still being investigated do not start more investigations", async () => {
    const scripted = llm();
    const app = await makeApp({}, scripted);
    for (let i = 0; i < 3; i++) await postSigned(app, "datadog-prod", loadSamples()[0].payload);
    await app.state.runner.idle();
    expect(app.state.store.items.size).toBe(1);
    expect(scripted.requests).toHaveLength(2); // one investigation: two model turns
    await app.close();
  });

  it("an alert from before the agent was on can be investigated from its page", async () => {
    const url = `sqlite:///${path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agent-")), "t.db")}`;
    let app = await makeApp({ database_url: url }); // agent off
    const id = (await postSigned(app, "datadog-prod", loadSamples()[0].payload)).json().investigation_id;
    await app.close();

    const scripted = llm();
    app = await makeApp({ database_url: url }, scripted); // agent on: nothing starts by itself
    let page = (await app.inject(`/investigations/${id}`)).body;
    expect(page).toContain("Not investigated by AI.");
    expect(page).toContain("Reason: This alert arrived before AI investigation was turned on.");
    expect(page).not.toContain("Waiting for the AI agent");
    expect(page).not.toContain('http-equiv="refresh"');
    expect(page).toContain(`action="/investigations/${id}/investigate"`);
    expect(scripted.requests).toHaveLength(0);

    const res = await app.inject({ method: "POST", url: `/investigations/${id}/investigate` });
    expect([res.statusCode, res.headers.location]).toEqual([303, `/investigations/${id}`]);
    await app.state.runner.idle();
    expect(app.state.store.get(id)!.status).toBe("concluded");
    page = (await app.inject(`/investigations/${id}`)).body;
    expect(page).toContain("AI verdict: concluded");
    expect(page).not.toContain("Investigate with AI"); // concluded: no button
    expect((await app.inject({ method: "POST", url: "/investigations/nope/investigate" })).statusCode).toBe(404);
    await app.close();
  });

  it("the button bypasses AGENT_MIN_SEVERITY; a run cut off by a restart says so", async () => {
    const app = await makeApp({ agent_min_severity: "SEV1" }, llm());
    const sev2 = loadSamples().find((s) => s.source_id === "datadog-prod" && JSON.stringify(s.payload).includes("P2"))!;
    const id = (await postSigned(app, "datadog-prod", sev2.payload)).json().investigation_id;
    const inv = app.state.store.get(id)!;
    expect(inv.agent_note).toContain("below AGENT_MIN_SEVERITY=SEV1");
    const skipped = (await app.inject(`/investigations/${id}`)).body;
    expect(skipped).toContain("Reason: SEV2 is below AGENT_MIN_SEVERITY=SEV1");
    expect(skipped).toContain("Investigate with AI");
    expect((await app.inject("/?partial=1")).body).toContain("SEV2 is below AGENT_MIN_SEVERITY=SEV1"); // reason in the list too
    await app.inject({ method: "POST", url: `/investigations/${id}/investigate` });
    await app.state.runner.idle();
    expect(inv.status).toBe("concluded");

    inv.status = "running"; // as saved by a process that then stopped
    inv.verdict = null;
    const page = (await app.inject(`/investigations/${id}`)).body;
    expect(page).toContain("Reason: Interrupted: the app restarted before the AI investigation finished.");
    expect(page).toContain("Investigate with AI");
    await app.close();
  });

  it("the verdict and trace survive a restart", async () => {
    const url = `sqlite:///${path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agent-")), "t.db")}`;
    let app = await makeApp({ database_url: url }, llm());
    const id = (await postSigned(app, "datadog-prod", loadSamples()[0].payload)).json().investigation_id;
    await app.state.runner.idle();
    await app.close();
    app = await makeApp({ database_url: url });
    const inv = app.state.store.get(id)!;
    expect(inv.verdict!.status).toBe("concluded");
    expect(inv.trace.map((t) => t.id)).toEqual(["tc_1", "tc_2", "verdict"]);
    await app.close();
  });
});

// ---------------------------------------------------------------- the real client's request shape

it("the Anthropic client sends Opus 5.5 with adaptive thinking, effort, caching, fallbacks and strict tools", async () => {
  let sent: any;
  let options: any;
  const fake = { beta: { messages: { create: async (params: any, opts: any) => { sent = params; options = opts; return message([]); } } } } as any;
  const llm = new AnthropicLlm("claude-opus-5-5", "medium", fake);
  await llm.createTurn({ system: "s", tools: [{ name: "t", strict: true, input_schema: { type: "object" } } as any], messages: [{ role: "user", content: "hi" }], timeoutMs: 60_000 });
  expect(sent).toMatchObject({
    model: "claude-opus-5-5",
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "medium" },
    cache_control: { type: "ephemeral" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  });
  expect(sent.tool_choice).toBeUndefined(); // forced tool use is a 400 on this model
  expect("temperature" in sent).toBe(false);
  expect(options.timeout).toBe(60_000);
  expect(loadSettings({}, {}).llm_model).toBe("claude-opus-5-5");
});

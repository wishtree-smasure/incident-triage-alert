/** The Ollama adapter with a fake fetch (no Ollama needed): request translation, replies, errors, wiring. */

import { describe, expect, it } from "vitest";
import { costOf, LlmError, LlmTimeoutError } from "../src/agent/llm.js";
import { investigate } from "../src/agent/loop.js";
import { nodePostJson, OllamaLlm, toOllamaMessages, type PostJson } from "../src/agent/ollama.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { agentActive, InvestigationRunner, makeLlm } from "../src/agent/runner.js";
import { ALL_TOOLS } from "../src/agent/tools.js";
import { MockConnector } from "../src/connectors/mock.js";
import { Investigation } from "../src/models.js";
import { normalize } from "../src/normalizers/index.js";
import { loadSettings } from "../src/settings.js";
import { InvestigationStore } from "../src/store.js";
import { loadSamples, testRegistry } from "./helpers.js";

type Call = { url: string; body: any };

/** A POST that answers each /api/chat call with the next scripted Ollama reply. */
function fakeFetch(replies: (object | ((body: any) => object))[], calls: Call[] = []): PostJson {
  return async (url, raw) => {
    const body = JSON.parse(raw);
    calls.push({ url, body });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    const json = typeof r === "function" ? r(body) : r;
    return { status: 200, text: JSON.stringify(json) };
  };
}

const reply = (message: object, extra: object = {}) => ({
  model: "qwen3:8b", message: { role: "assistant", content: "", ...message }, done: true, done_reason: "stop",
  prompt_eval_count: 900, eval_count: 120, ...extra,
});
const toolCall = (name: string, args: unknown) => ({ function: { name, arguments: args } });

const VERDICT = {
  status: "concluded", severity: "SEV2", category: "deployment", summary: "A deploy broke checkout.",
  root_cause: "Deploy v2.14.0", confidence: "medium",
  evidence: [{ claim: "deploy 12 min before the alert", tool_call_id: "tc_1", source_link: null }],
  ruled_out: [], blast_radius: { services: ["checkout-api"], user_impact: "Checkout fails" }, next_checks: ["Roll back"],
};

const registry = testRegistry();
function alertInvestigation(): Investigation {
  const sample = loadSamples()[0];
  const alert = normalize(registry.get(sample.source_id)!, sample.payload);
  return new Investigation({ id: "inv1", source_id: sample.source_id, service: alert.service, alert });
}

describe("Ollama adapter", () => {
  it("translates a whole investigation and produces a verdict", async () => {
    const calls: Call[] = [];
    const llm = new OllamaLlm("qwen3:8b", {
      baseUrl: "http://ollama:11434/", numCtx: 16384,
      post: fakeFetch([
        reply({ content: "Checking recent changes first.", tool_calls: [toolCall("get_recent_changes", { service: "checkout-api", hours: null })] }),
        reply({ tool_calls: [toolCall("submit_verdict", JSON.stringify(VERDICT))] }), // arguments as a JSON string also work
      ], calls),
    });
    const inv = alertInvestigation();
    const verdict = await investigate(inv, {
      llm, connector: new MockConnector("bad_deploy_datadog", inv.alert.fired_at), sourceName: "Datadog", maxToolCalls: 10, maxSeconds: 60,
    });

    expect(verdict).toMatchObject({ status: "concluded", root_cause: "Deploy v2.14.0", model: "qwen3:8b", est_cost_usd: 0, tool_calls_used: 1, tokens_used: 2040 });
    expect(inv.trace.map((t) => t.id)).toEqual(["tc_1", "verdict"]);
    expect(inv.trace[0].note).toBe("Checking recent changes first.");

    expect(calls[0].url).toBe("http://ollama:11434/api/chat");
    expect(calls[0].body).toMatchObject({ model: "qwen3:8b", stream: false, think: false, keep_alive: "30m", options: { num_ctx: 16384 } });
    expect(calls[0].body.tools).toHaveLength(ALL_TOOLS.length);
    expect(calls[0].body.tools[0]).toMatchObject({ type: "function", function: { name: "query_logs", parameters: { type: "object" } } });
    // second request: system, alert, assistant tool call, tool result (with its tc id)
    const msgs = calls[1].body.messages;
    expect(msgs.map((m: any) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(msgs[2].tool_calls[0].function).toEqual({ name: "get_recent_changes", arguments: { service: "checkout-api", hours: null } });
    expect(msgs[3]).toMatchObject({ role: "tool", tool_name: "get_recent_changes" });
    expect(msgs[3].content).toContain('"tool_call_id":"tc_1"');
  });

  it("sends tool errors and loop reminders as messages, and drops thinking", () => {
    const msgs = toOllamaMessages("sys", [
      { role: "user", content: "alert" },
      { role: "assistant", content: [{ type: "thinking", thinking: "hmm", signature: "" }, { type: "tool_use", id: "a", name: "top_errors", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "not run", is_error: true }, { type: "text", text: "Call submit_verdict now." }] },
    ] as any);
    expect(msgs).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "alert" },
      { role: "assistant", content: "", tool_calls: [{ function: { name: "top_errors", arguments: {} } }] },
      { role: "tool", tool_name: "top_errors", content: "ERROR: not run" },
      { role: "user", content: "Call submit_verdict now." },
    ]);
  });

  it("reports errors and timeouts in a way the loop understands", async () => {
    const notFound = new OllamaLlm("nope", { baseUrl: "http://x", numCtx: 1, post: async () => ({ status: 404, text: '{"error":"model not found"}' }) });
    await expect(notFound.createTurn({ system: "", tools: [], messages: [], timeoutMs: 1000 })).rejects.toThrow(/404 \(pull it first: ollama pull nope\)/);

    const down = new OllamaLlm("m", { baseUrl: "http://x", numCtx: 1, post: async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); } });
    await expect(down.createTurn({ system: "", tools: [], messages: [], timeoutMs: 1000 })).rejects.toThrow(/is `ollama serve` running\?\): ECONNREFUSED$/);
    await expect(down.createTurn({ system: "", tools: [], messages: [], timeoutMs: 1000 })).rejects.toBeInstanceOf(LlmError);

    const slow = new OllamaLlm("m", { baseUrl: "http://x", numCtx: 1, post: async () => { throw new DOMException("t", "TimeoutError"); } });
    await expect(slow.createTurn({ system: "", tools: [], messages: [], timeoutMs: 1000 })).rejects.toBeInstanceOf(LlmTimeoutError);

    const inv = alertInvestigation();
    const verdict = await investigate(inv, { llm: slow, connector: new MockConnector("bad_deploy_datadog", inv.alert.fired_at), sourceName: "Datadog", maxToolCalls: 10, maxSeconds: 60 });
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.summary).toContain("time cap");
  });

  it("is chosen by LLM_PROVIDER=ollama and needs no API key", () => {
    const settings = loadSettings({}, { LLM_PROVIDER: "ollama", OLLAMA_MODEL: "llama3.1:8b", OLLAMA_URL: "http://gpu-box:11434" });
    expect(agentActive(settings, {})).toBe(true);
    expect(makeLlm(settings)).toBeInstanceOf(OllamaLlm);
    expect(makeLlm(settings).model).toBe("llama3.1:8b");
    expect(agentActive(loadSettings({}, {}), {})).toBe(false); // anthropic without a key stays off
    expect(loadSettings({}, { LLM_PROVIDER: "ollama" })).toMatchObject({ ollama_model: "qwen3:1.7b", ollama_think: false, ollama_keep_alive: "30m", ollama_num_ctx: 16384 });
    expect(agentActive(loadSettings({}, { LLM_PROVIDER: "ollama", AGENT_ENABLED: "false" }), {})).toBe(false);
  });

  it("prices local models at zero and unknown Claude models like Opus", () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 0 };
    expect(costOf("qwen3:8b", usage)).toBe(0);
    expect(costOf("claude-something-new", usage)).toBe(4);
  });

  it("investigates only alerts at or above AGENT_MIN_SEVERITY", async () => {
    const calls: Call[] = [];
    const llm = new OllamaLlm("qwen3:8b", { baseUrl: "http://x", numCtx: 1, post: fakeFetch([reply({ content: "done" })], calls) });
    const settings = loadSettings({ agent_min_severity: "SEV1", max_investigation_sec: 5 }, {});
    const runner = InvestigationRunner.create({ store: new InvestigationStore(), registry, settings, llm });
    const make = (id: string, hint: "SEV1" | "SEV2" | null) => {
      const inv = alertInvestigation();
      inv.id = id;
      inv.alert.severity_hint = hint;
      return inv;
    };
    const sev1 = make("a", "SEV1"), sev2 = make("b", "SEV2"), unknown = make("c", null);
    for (const inv of [sev1, sev2, unknown]) await runner.submit(inv);
    await runner.idle();
    expect(sev1.status).not.toBe("queued");
    expect(calls.length).toBeGreaterThan(0);
    expect([sev2.status, sev2.agent_note]).toEqual(["queued", expect.stringContaining("SEV2 is below AGENT_MIN_SEVERITY=SEV1 (only show-stopper")]);
    expect(unknown.agent_note).toContain("unknown severity is below");
  });

  it("the real HTTP client waits for a slow server and only stops at the investigation's time limit", async () => {
    let delay = 300;
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ echo: JSON.parse(body) })), delay));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`;
    try {
      const res = await nodePostJson(url, JSON.stringify({ a: 1 }), AbortSignal.timeout(5_000));
      expect([res.status, JSON.parse(res.text)]).toEqual([200, { echo: { a: 1 } }]);
      delay = 2_000;
      await expect(nodePostJson(url, "{}", AbortSignal.timeout(200))).rejects.toMatchObject({ name: expect.stringMatching(/^(AbortError|TimeoutError)$/) });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("local models get shorter tool results (less to read on a CPU)", async () => {
    const calls: Call[] = [];
    const llm = new OllamaLlm("qwen3:1.7b", { baseUrl: "http://x", numCtx: 1, post: fakeFetch([
      reply({ tool_calls: [toolCall("query_logs", { service: "checkout-api", query: "*", start: null, end: null, limit: 50 })] }),
      reply({ content: "no verdict" }),
    ], calls) });
    const store = new InvestigationStore();
    const runner = InvestigationRunner.create({ store, registry, settings: loadSettings({ llm_provider: "ollama", max_investigation_sec: 5 }, {}), llm });
    const inv = alertInvestigation();
    await runner.submit(inv);
    await runner.idle();
    const toolMsg = calls[1].body.messages.find((m: any) => m.role === "tool");
    expect(toolMsg.content.length).toBeLessThan(1700);
    expect(toolMsg.content).toContain("[truncated:");
  });
});

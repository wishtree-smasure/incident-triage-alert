/**
 * A local model through Ollama's native chat API (POST /api/chat), so incident data never leaves
 * your machines and investigations cost nothing per call.
 *
 * The investigation loop speaks the Anthropic Messages format; this adapter translates each
 * request to Ollama's format and the reply back:
 * - tool_use blocks <-> assistant `tool_calls`; tool_result blocks -> `tool` messages;
 * - thinking blocks are not sent back (Ollama has no signed thinking to preserve);
 * - Ollama gives tool calls no ids, so ids are made here and kept in the conversation.
 *
 * Small local models are weaker at multi-step investigation than Claude: expect more
 * "inconclusive" verdicts. The loop's checks (cited ids must exist, caps) apply unchanged.
 */

import http from "node:http";
import https from "node:https";
import type Anthropic from "@anthropic-ai/sdk";
import { LlmError, LlmTimeoutError, type LlmClient, type TurnRequest } from "./llm.js";

type OllamaMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: { function: { name: string; arguments: unknown } }[] }
  | { role: "tool"; content: string; tool_name: string };

interface OllamaResponse {
  model: string;
  message: { role: string; content?: string; thinking?: string; tool_calls?: { function: { name: string; arguments: unknown } }[] };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Minimal HTTP POST: what the adapter needs from fetch (tests pass a fake). */
export type PostJson = (url: string, body: string, signal: AbortSignal) => Promise<{ status: number; text: string }>;

/**
 * POST with node:http, not fetch: Node's fetch gives up after 300 s without response headers,
 * and a local model on a CPU can take longer than that to read a long prompt. The only time limit
 * here is the investigation's own (the signal).
 */
export const nodePostJson: PostJson = (url, body, signal) =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === "https:" ? https : http).request(
      u,
      { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });

export interface OllamaOptions {
  baseUrl: string;
  /** Context window in tokens; Ollama's default (a few thousand) is too small for an investigation. */
  numCtx: number;
  /** Let thinking models think before answering (false: answer directly, much faster on a CPU). */
  think?: boolean;
  /** How long Ollama keeps the model in memory after a request, e.g. "30m". */
  keepAlive?: string;
  post?: PostJson;
}

export class OllamaLlm implements LlmClient {
  private nextId = 0;
  private readonly post: PostJson;

  constructor(readonly model: string, private readonly opts: OllamaOptions) {
    this.post = opts.post ?? nodePostJson;
  }

  async createTurn(request: TurnRequest): Promise<Anthropic.Beta.BetaMessage> {
    const url = `${this.opts.baseUrl.replace(/\/+$/, "")}/api/chat`;
    const body = {
      model: this.model,
      stream: false,
      think: this.opts.think ?? false,
      keep_alive: this.opts.keepAlive ?? "30m",
      messages: toOllamaMessages(request.system, request.messages),
      tools: request.tools.map(toOllamaTool),
      options: { temperature: 0.2, num_ctx: this.opts.numCtx },
    };
    let res: { status: number; text: string };
    try {
      res = await this.post(url, JSON.stringify(body), AbortSignal.timeout(Math.max(5_000, request.timeoutMs)));
    } catch (e) {
      const err = e as Error & { code?: string; cause?: unknown };
      if (err.name === "TimeoutError" || err.name === "AbortError") throw new LlmTimeoutError();
      const detail = err.code ?? (err.cause instanceof Error ? err.cause.message : err.message);
      throw new LlmError(`cannot reach Ollama at ${this.opts.baseUrl} (is \`ollama serve\` running?): ${detail}`);
    }
    if (res.status < 200 || res.status >= 300) {
      const hint = res.status === 404 ? ` (pull it first: ollama pull ${this.model})` : "";
      throw new LlmError(`Ollama returned ${res.status}${hint}: ${res.text.slice(0, 300)}`);
    }
    return this.fromOllama(JSON.parse(res.text) as OllamaResponse);
  }

  private fromOllama(r: OllamaResponse): Anthropic.Beta.BetaMessage {
    const content: Record<string, unknown>[] = [];
    if (r.message.thinking?.trim()) content.push({ type: "thinking", thinking: r.message.thinking.trim(), signature: "" });
    if (r.message.content?.trim()) content.push({ type: "text", text: r.message.content.trim() });
    for (const call of r.message.tool_calls ?? []) {
      content.push({ type: "tool_use", id: `ollama_${++this.nextId}`, name: call.function.name, input: parseArgs(call.function.arguments) });
    }
    const hasTools = (r.message.tool_calls ?? []).length > 0;
    return {
      id: `ollama_msg_${this.nextId}`,
      type: "message",
      role: "assistant",
      model: r.model || this.model,
      content,
      stop_reason: hasTools ? "tool_use" : r.done_reason === "length" ? "max_tokens" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: r.prompt_eval_count ?? 0, output_tokens: r.eval_count ?? 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    } as unknown as Anthropic.Beta.BetaMessage;
  }
}

function parseArgs(args: unknown): unknown {
  if (typeof args !== "string") return args ?? {};
  try {
    return JSON.parse(args);
  } catch {
    return { _unparsed: args };
  }
}

function toOllamaTool(tool: Anthropic.Beta.BetaToolUnion) {
  const t = tool as Anthropic.Beta.BetaTool;
  return { type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } };
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.map((b: any) => (b.type === "text" ? b.text : "")).join("\n") : "";

/** Anthropic-format conversation -> Ollama chat messages. */
export function toOllamaMessages(system: string, messages: Anthropic.Beta.BetaMessageParam[]): OllamaMessage[] {
  const out: OllamaMessage[] = [{ role: "system", content: system }];
  const toolNames = new Map<string, string>(); // tool_use id -> tool name
  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    if (m.role === "assistant") {
      const calls = [];
      let text = "";
      for (const b of m.content as any[]) {
        if (b.type === "text") text += (text ? "\n" : "") + b.text;
        if (b.type === "tool_use") {
          toolNames.set(b.id, b.name);
          calls.push({ function: { name: b.name, arguments: b.input } });
        }
      }
      out.push(calls.length ? { role: "assistant", content: text, tool_calls: calls } : { role: "assistant", content: text });
      continue;
    }
    // user turn: tool results first (in order), then any plain text
    const texts: string[] = [];
    for (const b of m.content as any[]) {
      if (b.type === "tool_result") {
        const text = textOf(b.content);
        out.push({ role: "tool", tool_name: toolNames.get(b.tool_use_id) ?? "", content: b.is_error ? `ERROR: ${text}` : text });
      } else if (b.type === "text") {
        texts.push(b.text);
      }
    }
    if (texts.length) out.push({ role: "user", content: texts.join("\n") });
  }
  return out;
}

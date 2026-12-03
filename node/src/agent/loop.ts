/**
 * The investigation loop (FR7): Claude calls the read-only tools until it calls submit_verdict.
 *
 * - Hard caps: MAX_TOOL_CALLS data tool calls or MAX_INVESTIGATION_SEC seconds, whichever comes
 *   first. Reaching a cap makes the verdict "inconclusive", from the evidence so far.
 * - Every step (tool, arguments, redacted result, duration, tokens) is recorded in the trace.
 * - The conversation is append-only: each response is added whole (thinking blocks included) and
 *   nothing earlier is ever edited, which keeps the prompt cache and the model's reasoning valid.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { Connector } from "../connectors/base.js";
import { VerdictSchema, type Investigation, type Verdict } from "../models.js";
import { redact } from "../redact.js";
import { costOf, LlmTimeoutError, tokensOf, type LlmClient } from "./llm.js";
import { alertMessage, budgetSpentMessage, NO_VERDICT_REMINDER, SYSTEM_PROMPT } from "./prompts.js";
import { ALL_TOOLS, isDataTool, runDataTool, VerdictInputSchema, type VerdictInput } from "./tools.js";

export interface LoopOptions {
  llm: LlmClient;
  connector: Connector;
  sourceName: string;
  maxToolCalls: number;
  maxSeconds: number;
  /** Max characters of each tool result the model sees (default 4,000). */
  resultChars?: number;
  now?: () => number;
  /** Called after every step, so the trace shows up while the investigation runs. */
  onStep?: () => Promise<void> | void;
}

const MAX_REMINDERS = 2; // turns without any tool call before we stop asking for a verdict
const MAX_CORRECTIONS = 2; // invalid submit_verdict calls before we stop asking for a fix
const TRACE_CHARS = 1500;

type Totals = { toolCalls: number; tokens: number; cost: number; started: number };

/** Investigate one alert. Fills inv.trace as it goes and returns the verdict; never throws. */
export async function investigate(inv: Investigation, opts: LoopOptions): Promise<Verdict> {
  const now = opts.now ?? Date.now;
  const totals: Totals = { toolCalls: 0, tokens: 0, cost: 0, started: now() };
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: "user", content: alertMessage(inv.alert, opts.sourceName, opts.maxToolCalls) },
  ];
  let cap: string | null = null; // why the investigation must end inconclusive
  let reminders = 0;
  let corrections = 0;

  const finish = (input: VerdictInput | null, status: Verdict["status"], reason = ""): Verdict =>
    makeVerdict(inv, input, status, reason, totals, now, opts.llm.model);

  for (;;) {
    const remainingMs = opts.maxSeconds * 1000 - (now() - totals.started);
    if (remainingMs <= 0) {
      return finish(null, "inconclusive", `Stopped at the ${opts.maxSeconds}-second time cap before a verdict was submitted.`);
    }

    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await opts.llm.createTurn({ system: SYSTEM_PROMPT, tools: ALL_TOOLS, messages, timeoutMs: remainingMs });
    } catch (e) {
      if (e instanceof Anthropic.APIConnectionTimeoutError || e instanceof LlmTimeoutError) {
        return finish(null, "inconclusive", `Stopped at the ${opts.maxSeconds}-second time cap while the model was still working.`);
      }
      return finish(null, "failed", `The LLM request failed: ${describeError(e)}`);
    }
    const turnTokens = tokensOf(response.usage);
    totals.tokens += turnTokens;
    totals.cost += costOf(response.model, response.usage);
    messages.push({ role: "assistant", content: response.content as Anthropic.Beta.BetaContentBlockParam[] });

    if (response.stop_reason === "refusal") {
      const category = response.stop_details?.category ? ` (${response.stop_details.category})` : "";
      return finish(null, "failed", `The model declined to continue this investigation${category}.`);
    }

    const note = noteOf(response.content);
    const uses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (!uses.length) {
      if (reminders++ >= MAX_REMINDERS) return finish(null, "inconclusive", "The model stopped without submitting a verdict.");
      messages.push({ role: "user", content: NO_VERDICT_REMINDER });
      continue;
    }

    const results: Anthropic.Beta.BetaContentBlockParam[] = [];
    let first = true; // the turn's tokens and reasoning note are shown on its first step
    let verdict: Verdict | null = null;

    for (const use of uses) {
      if (use.name === "submit_verdict") continue;
      const started = now();
      if (!isDataTool(use.name)) {
        results.push(errorResult(use.id, `unknown tool ${use.name}`));
        continue;
      }
      if (totals.toolCalls >= opts.maxToolCalls) {
        cap = `Reached the cap of ${opts.maxToolCalls} tool calls.`;
        results.push(errorResult(use.id, "not run: the tool-call budget is used up"));
        continue;
      }
      const id = `tc_${++totals.toolCalls}`;
      const outcome = await runDataTool(use.name, use.input, id, opts.connector, inv.alert.fired_at, opts.resultChars);
      inv.trace.push({
        id, tool: use.name, args: use.input as Record<string, unknown>, result_summary: outcome.text.slice(0, TRACE_CHARS),
        duration_ms: now() - started, tokens: first ? turnTokens : 0, note: first ? note : "",
      });
      first = false;
      results.push({ type: "tool_result", tool_use_id: use.id, content: outcome.text, is_error: outcome.isError });
      if (totals.toolCalls >= opts.maxToolCalls) cap = `Reached the cap of ${opts.maxToolCalls} tool calls.`;
    }

    const submit = uses.find((u) => u.name === "submit_verdict");
    if (submit) {
      const check = checkVerdict(submit.input, new Set(inv.trace.map((t) => t.id)));
      inv.trace.push({
        id: "verdict", tool: "submit_verdict", args: submit.input as Record<string, unknown>,
        result_summary: check.ok ? "accepted" : `rejected: ${check.error}`, duration_ms: 0, tokens: first ? turnTokens : 0, note: first ? note : "",
      });
      if (check.ok) {
        verdict = finish(check.verdict, cap ? "inconclusive" : check.verdict.status, cap ?? "");
      } else if (corrections++ >= MAX_CORRECTIONS) {
        return finish(null, "inconclusive", `The submitted verdict stayed invalid: ${check.error}`);
      } else {
        results.push(errorResult(submit.id, `verdict rejected: ${check.error}. Fix it and call submit_verdict again.`));
      }
    }
    await opts.onStep?.();
    if (verdict) return verdict;

    if (cap) results.push({ type: "text", text: budgetSpentMessage(opts.maxToolCalls) });
    messages.push({ role: "user", content: results });
  }
}

function errorResult(toolUseId: string, message: string): Anthropic.Beta.BetaToolResultBlockParam {
  return { type: "tool_result", tool_use_id: toolUseId, content: message, is_error: true };
}

/** The model's visible reasoning for a turn: thinking summaries and any text before its tool calls. */
function noteOf(content: Anthropic.Beta.BetaContentBlock[]): string {
  const parts = content.flatMap((b) => (b.type === "thinking" ? [b.thinking] : b.type === "text" ? [b.text] : []));
  return redact(parts.join("\n").trim()).slice(0, 800);
}

type Check = { ok: true; verdict: VerdictInput } | { ok: false; error: string };

/** A verdict must match the schema, cite only tool calls that happened, and have evidence if concluded. */
export function checkVerdict(input: unknown, knownIds: Set<string>): Check {
  const parsed = VerdictInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  const v = parsed.data;
  const unknown = v.evidence.map((e) => e.tool_call_id).filter((id) => !knownIds.has(id));
  if (unknown.length) return { ok: false, error: `evidence cites tool calls that did not happen: ${unknown.join(", ")}` };
  if (v.status === "concluded" && !v.evidence.length) return { ok: false, error: "a concluded verdict needs at least one evidence item" };
  return { ok: true, verdict: v };
}

function makeVerdict(inv: Investigation, input: VerdictInput | null, status: Verdict["status"], reason: string, totals: Totals, now: () => number, model: string): Verdict {
  const measured = {
    investigation_id: inv.id,
    model,
    duration_sec: Math.round((now() - totals.started) / 100) / 10,
    tool_calls_used: totals.toolCalls,
    tokens_used: totals.tokens,
    est_cost_usd: Math.round(totals.cost * 10000) / 10000,
  };
  if (input) {
    const summary = reason && status !== input.status ? `${input.summary} (${reason})` : input.summary;
    return VerdictSchema.parse({ ...input, ...measured, status, summary });
  }
  // No usable verdict from the model: say what happened, from the evidence so far.
  return VerdictSchema.parse({
    ...measured,
    status,
    severity: inv.alert.severity_hint ?? "SEV3",
    category: "unknown",
    summary: `${/[.!?]$/.test(reason) ? reason : `${reason}.`} ${totals.toolCalls} tool call${totals.toolCalls === 1 ? "" : "s"} ran; see the trace for what was found.`,
    root_cause: "Insufficient evidence",
    confidence: "low",
    evidence: [],
    ruled_out: [],
    blast_radius: { services: [inv.service], user_impact: "Unknown" },
    next_checks: ["Review the trace below", "Investigate manually, or re-run with a larger MAX_TOOL_CALLS / MAX_INVESTIGATION_SEC"],
  });
}

function describeError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return "authentication failed (check ANTHROPIC_API_KEY)";
  if (e instanceof Anthropic.RateLimitError) return "rate limited by the API";
  if (e instanceof Anthropic.APIError) return `API error ${e.status ?? ""}: ${e.message}`.trim();
  return (e as Error).message ?? String(e);
}

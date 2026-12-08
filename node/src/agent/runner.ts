/**
 * Runs AI investigations in the background, one queue for the whole app:
 * at most MAX_CONCURRENT_INVESTIGATIONS at a time and MAX_INVESTIGATIONS_PER_HOUR in total
 * (a cost guard: demo mode alone creates new alerts all day). Alerts over the budget, or that
 * arrive while the agent is off, stay "queued" with a note saying why.
 */

import type { Investigation } from "../models.js";
import type { Registry } from "../registry.js";
import type { Settings } from "../settings.js";
import type { InvestigationStore } from "../store.js";
import { connectorFor } from "../connectors/index.js";
import { AnthropicLlm, type LlmClient } from "./llm.js";
import { investigate } from "./loop.js";
import { OllamaLlm } from "./ollama.js";

export function agentActive(settings: Settings, env: NodeJS.ProcessEnv = process.env): boolean {
  if (settings.agent_enabled === "true") return true;
  if (settings.agent_enabled === "false") return false;
  if (settings.llm_provider === "ollama") return true;
  return Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
}

/** The LLM the settings ask for. */
export function makeLlm(settings: Settings): LlmClient {
  if (settings.llm_provider === "ollama") {
    return new OllamaLlm(settings.ollama_model, {
      baseUrl: settings.ollama_url, numCtx: settings.ollama_num_ctx, think: settings.ollama_think, keepAlive: settings.ollama_keep_alive,
    });
  }
  return new AnthropicLlm(settings.llm_model, settings.llm_effort);
}

/** Where an alert stands with the AI, for the alert list and the alert page. */
export interface AiStatus {
  state: "running" | "waiting" | "done" | "not_investigated";
  /** Short text for a badge, e.g. "AI 35%" or "Not investigated". */
  label: string;
  /** One sentence: what is happening, or why the AI did not (or could not) investigate. */
  reason: string;
  /** While running: share of the investigation's limits used so far (1-99). */
  percent: number | null;
  /** While running: the step it is on. */
  step: string;
  /** Show the "Investigate with AI" button. */
  canInvestigate: boolean;
}

const TOOL_LABELS: Record<string, string> = {
  query_logs: "searching logs", top_errors: "grouping errors", get_metrics: "reading metrics",
  get_traces: "reading traces", get_audit_events: "checking the audit log", get_recent_changes: "checking recent changes",
  submit_verdict: "writing the verdict",
};

const minutes = (sec: number) => (sec < 90 ? `${Math.round(sec)} s` : `${Math.round(sec / 60)} min`);

export interface RunnerDeps {
  store: InvestigationStore;
  registry: Registry;
  settings: Settings;
  /** The LLM to use; null = the agent is off. */
  llm: LlmClient | null;
  now?: () => number;
}

export class InvestigationRunner {
  private readonly queue: Investigation[] = [];
  private running = 0;
  private startedAt: number[] = []; // start times in the last hour, for the hourly budget
  private waiters: (() => void)[] = [];
  private readonly pending = new Set<string>(); // ids queued or running in this process
  private readonly startedRun = new Map<string, number>(); // id -> when its investigation started

  constructor(private readonly deps: RunnerDeps) {}

  static create(deps: Omit<RunnerDeps, "llm"> & { llm?: LlmClient | null }): InvestigationRunner {
    const { settings } = deps;
    const llm = deps.llm !== undefined ? deps.llm
      : agentActive(settings) ? makeLlm(settings) : null;
    return new InvestigationRunner({ ...deps, llm });
  }

  get enabled(): boolean {
    return this.deps.llm !== null;
  }

  /** Is this alert waiting for, or in, an AI investigation right now? (False after a restart.) */
  isPending(id: string): boolean {
    return this.pending.has(id);
  }

  /** How many investigations are ahead of this one in the queue (0 when it is next or running). */
  aheadOf(id: string): number {
    const i = this.queue.findIndex((q) => q.id === id);
    return i < 0 ? 0 : i + this.running;
  }

  /** Where this alert stands with the AI, and why. */
  statusOf(inv: Investigation): AiStatus {
    const enabled = this.enabled;
    const { max_tool_calls: maxCalls, max_investigation_sec: maxSec } = this.deps.settings;
    const base = { percent: null, step: "", canInvestigate: false };
    const notInvestigated = (reason: string): AiStatus => {
      // Saved notes start with "Not investigated…:"; the page already says that.
      const why = reason.replace(/^Not investigated( by AI)?: /, "");
      return { ...base, state: "not_investigated", label: "Not investigated", reason: why.charAt(0).toUpperCase() + why.slice(1), canInvestigate: enabled };
    };

    if (this.pending.has(inv.id)) {
      const started = this.startedRun.get(inv.id);
      if (started === undefined) {
        const ahead = this.aheadOf(inv.id);
        return { ...base, state: "waiting", label: "AI waiting", percent: 0,
          reason: `Waiting for the AI agent to start${ahead ? `: ${ahead} investigation${ahead === 1 ? "" : "s"} ahead` : ""}.` };
      }
      // Progress against the limits: tool calls or time, whichever is further along. It usually finishes before 100%.
      const elapsed = ((this.deps.now ?? Date.now)() - started) / 1000;
      const calls = inv.trace.filter((t) => t.id.startsWith("tc_")).length;
      const percent = Math.max(1, Math.min(99, Math.round(100 * Math.max(calls / maxCalls, elapsed / maxSec))));
      const last = inv.trace[inv.trace.length - 1];
      const step = last ? `${TOOL_LABELS[last.tool] ?? last.tool} done, model is deciding the next step` : "model is reading the alert";
      return { ...base, state: "running", label: `AI ${percent}%`, percent, step,
        reason: `${calls} of ${maxCalls} tool calls, ${minutes(elapsed)} of ${minutes(maxSec)}.` };
    }
    if (inv.verdict) {
      const v = inv.verdict;
      if (v.status === "concluded") return { ...base, state: "done", label: "AI concluded", reason: v.summary };
      const why = v.status === "failed" ? "The AI investigation failed" : "The AI could not establish a root cause";
      return { ...base, state: "done", label: v.status === "failed" ? "AI failed" : "AI inconclusive", reason: `${why}: ${v.summary}`, canInvestigate: enabled };
    }
    if (inv.status === "running") return notInvestigated("Interrupted: the app restarted before the AI investigation finished.");
    if (inv.status === "failed" && inv.agent_note) return notInvestigated(inv.agent_note);
    if (!enabled) return { ...notInvestigated("AI investigation is off: set ANTHROPIC_API_KEY, or LLM_PROVIDER=ollama for a local model."), canInvestigate: false };
    if (inv.agent_note && !inv.agent_note.startsWith("AI investigation is off")) return notInvestigated(inv.agent_note);
    return notInvestigated("This alert arrived before AI investigation was turned on.");
  }

  /**
   * Queue an investigation for a new alert. `manual`: someone asked for it on the alert page, so
   * AGENT_MIN_SEVERITY does not apply and any earlier result is replaced. The hourly budget still does.
   */
  async submit(inv: Investigation, { manual = false } = {}): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    if (this.pending.has(inv.id)) return;
    if (!this.deps.llm) {
      inv.agent_note = "AI investigation is off: set ANTHROPIC_API_KEY, or LLM_PROVIDER=ollama for a local model, to turn it on.";
      return this.deps.store.save(inv);
    }
    const min = this.deps.settings.agent_min_severity;
    const severity = inv.alert.severity_hint ?? "SEV2";
    if (!manual && severity > min) { // "SEV1" < "SEV2" < ...: a bigger string is less severe
      inv.agent_note = `Not investigated by AI: ${inv.alert.severity_hint ?? "unknown severity"} is below AGENT_MIN_SEVERITY=${min}${min === "SEV1" ? " (only show-stopper alerts are investigated)" : ""}.`;
      return this.deps.store.save(inv);
    }
    this.startedAt = this.startedAt.filter((t) => now - t < 3600_000);
    if (this.startedAt.length >= this.deps.settings.max_investigations_per_hour) {
      inv.agent_note = `Not investigated: the budget of ${this.deps.settings.max_investigations_per_hour} AI investigations per hour is used up (MAX_INVESTIGATIONS_PER_HOUR).`;
      return this.deps.store.save(inv);
    }
    this.startedAt.push(now);
    inv.agent_note = "";
    if (manual) {
      inv.status = "queued";
      inv.verdict = null;
      inv.trace = [];
      await this.deps.store.save(inv);
    }
    this.pending.add(inv.id);
    this.queue.push(inv);
    this.pump();
  }

  /** Resolves when nothing is queued or running (for tests and shutdown). */
  idle(): Promise<void> {
    if (!this.running && !this.queue.length) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private pump(): void {
    while (this.running < this.deps.settings.max_concurrent_investigations && this.queue.length) {
      const inv = this.queue.shift()!;
      this.running++;
      this.run(inv).finally(() => {
        this.running--;
        this.pending.delete(inv.id);
        this.startedRun.delete(inv.id);
        this.pump();
        if (!this.running && !this.queue.length) this.waiters.splice(0).forEach((w) => w());
      });
    }
  }

  private async run(inv: Investigation): Promise<void> {
    const { store, registry, settings } = this.deps;
    inv.status = "running";
    this.startedRun.set(inv.id, (this.deps.now ?? Date.now)());
    await store.save(inv);
    try {
      const source = registry.get(inv.source_id);
      if (!source) throw new Error(`unknown source ${inv.source_id}`);
      const verdict = await investigate(inv, {
        llm: this.deps.llm!,
        connector: connectorFor(source, inv.alert.fired_at, settings),
        sourceName: registry.nameOf(source.id),
        maxToolCalls: settings.max_tool_calls,
        maxSeconds: settings.max_investigation_sec,
        resultChars: settings.tool_result_chars || (settings.llm_provider === "ollama" ? 1500 : undefined),
        now: this.deps.now,
        onStep: () => store.save(inv),
      });
      inv.verdict = verdict;
      inv.status = verdict.status;
    } catch (e) {
      // investigate() never throws; this is a setup problem (unknown source, no connector).
      inv.status = "failed";
      inv.agent_note = `Investigation could not start: ${(e as Error).message}`;
    }
    await store.save(inv);
  }
}

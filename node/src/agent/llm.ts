/**
 * The LLM behind the investigation, behind a small interface so another provider (e.g. Azure
 * OpenAI) can be added later and tests can script the model's turns. The message format is the
 * Anthropic Messages API's; another provider's adapter translates to and from it.
 */

import Anthropic from "@anthropic-ai/sdk";

export interface TurnRequest {
  system: string;
  tools: Anthropic.Beta.BetaToolUnion[];
  messages: Anthropic.Beta.BetaMessageParam[];
  /** Time left before the investigation's cap; the request is cut off after it. */
  timeoutMs: number;
}

export interface LlmClient {
  readonly model: string;
  createTurn(request: TurnRequest): Promise<Anthropic.Beta.BetaMessage>;
}

/** A provider-neutral LLM failure; its message is shown on the "failed" verdict. */
export class LlmError extends Error {}
/** The request ran past the investigation's time cap. */
export class LlmTimeoutError extends LlmError {
  constructor() {
    super("timed out");
  }
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Claude through the official Anthropic SDK. */
export class AnthropicLlm implements LlmClient {
  private readonly client: Anthropic;

  constructor(
    readonly model: string,
    private readonly effort: Effort,
    client?: Anthropic,
  ) {
    // Credentials come from the environment: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
    this.client = client ?? new Anthropic({ maxRetries: 2 });
  }

  createTurn(request: TurnRequest): Promise<Anthropic.Beta.BetaMessage> {
    return this.client.beta.messages.create(
      {
        model: this.model,
        max_tokens: 16000,
        // Thinking is always on for Claude Opus 5.5; effort sets how much. Summaries are kept in the trace.
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: this.effort },
        // System prompt and tools never change, and messages only grow: cache the prefix each turn.
        cache_control: { type: "ephemeral" },
        // If a safety classifier declines a turn, retry it on the model Anthropic recommends for that case.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: request.system,
        tools: request.tools,
        messages: request.messages,
      },
      { timeout: Math.max(5_000, request.timeoutMs) },
    );
  }
}

/** USD per million tokens: input, output, cache write (5 min), cache read. */
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [4, 20, 5, 0.2],
  "claude-opus-5": [5, 25, 6.25, 0.5],
  "claude-opus-4-8": [5, 25, 6.25, 0.5],
  "claude-sonnet-5-5": [2, 10, 2.5, 0.1],
  "claude-sonnet-5": [2, 10, 2.5, 0.2],
  "claude-haiku-5-5": [0.1, 0.5, 0.125, 0.01],
};

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

export function tokensOf(u: Usage): number {
  return u.input_tokens + u.output_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
}

/**
 * Estimated cost of one response, priced by the model that actually served it (a fallback may differ).
 * Models that are not Claude (e.g. a local Ollama model) cost nothing per call.
 */
export function costOf(model: string, u: Usage): number {
  const price = PRICES[model] ?? (model.startsWith("claude-") ? PRICES["claude-opus-5-5"] : null);
  if (!price) return 0;
  const [input, output, cacheWrite, cacheRead] = price;
  return (
    (u.input_tokens * input + u.output_tokens * output +
      (u.cache_creation_input_tokens ?? 0) * cacheWrite + (u.cache_read_input_tokens ?? 0) * cacheRead) / 1_000_000
  );
}

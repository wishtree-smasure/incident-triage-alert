/** Settings read from environment variables / the .env file (same names as the Python app). */

import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The node/ folder: source runs from node/src, compiled code from node/dist/src. */
export const NODE_ROOT = path.resolve(HERE, HERE.split(path.sep).includes("dist") ? "../.." : "..");
/** The repository root: config/, fixtures/ and sample_app/ are shared with the Python app. */
export const PROJECT_ROOT = path.dirname(NODE_ROOT);

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === "boolean" ? v : ["1", "true", "yes", "on"].includes(v.toLowerCase())));
const int = z.union([z.number(), z.string()]).transform((v) => Number(v)).pipe(z.number().int());

const SettingsSchema = z.object({
  // Which LLM investigates: "anthropic" (Claude, needs ANTHROPIC_API_KEY) or "ollama" (a local model).
  llm_provider: z.enum(["anthropic", "ollama"]).default("anthropic"),
  anthropic_api_key: z.string().default(""),
  llm_model: z.string().default("claude-opus-5-5"),
  llm_effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  ollama_url: z.string().default("http://localhost:11434"),
  ollama_model: z.string().default("qwen3:1.7b"),
  ollama_num_ctx: int.default(16384),
  ollama_think: bool.default(false), // let thinking models (qwen3, deepseek-r1) think first: better, much slower on a CPU
  ollama_keep_alive: z.string().default("30m"), // keep the model loaded between turns and alerts
  // Max characters of each tool result the model sees. 0 = 4,000 for Claude, 1,500 for Ollama (less to read on a CPU).
  tool_result_chars: int.default(0),
  // "auto": on for ollama; for anthropic, on when credentials are set (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN).
  agent_enabled: z.enum(["auto", "true", "false"]).default("auto"),
  // Only alerts at least this severe are investigated (SEV1 = show stoppers only). Unknown severity counts as SEV2.
  agent_min_severity: z.enum(["SEV1", "SEV2", "SEV3", "SEV4"]).default("SEV4"),
  max_investigations_per_hour: int.default(20), // a cost guard: alerts over it wait, not investigated
  max_concurrent_investigations: int.default(2),
  max_tool_calls: int.default(10),
  max_investigation_sec: int.default(180),
  dedup_ttl_min: int.default(15),
  teams_webhook_url: z.string().default(""),
  app_base_url: z.string().default("http://localhost:8000"),
  // The WishAI chat widget's script, added to every page; empty = no widget. Its origin is allowed by
  // the Content-Security-Policy (script, API calls, and inline styles, which the widget needs).
  chat_widget_url: z.string().default("https://wishai-tfv2.onrender.com/widget.js"),
  // Azure Monitor's public demo workspace (live sample apps, no account needed). When on, the app polls
  // it: request logs feed the API analysis, and exception / failure / slow-response spikes become alerts.
  azure_demo: bool.default(false),
  azure_logs_url: z.string().default("https://api.loganalytics.io/v1"),
  azure_logs_workspace: z.string().default("DEMO_WORKSPACE"),
  azure_logs_api_key: z.string().default("DEMO_KEY"), // Microsoft's documented public demo key, not a secret
  azure_poll_sec: int.default(60),
  azure_backfill_hours: int.default(24), // request logs loaded on the first poll
  // Where alerts and API calls are saved (see db.ts). Empty = memory only.
  database_url: z.string().default("sqlite:///data/triage.db"),
  demo_mode: bool.default(false), // run the sample shop + log watcher with the app (for a deployed demo)
  // Leave the sample applications (the sample shop and the six applications of the sample alerts) out of
  // both tabs, and do not run the sample shop: e.g. to show only the live Azure applications.
  hide_sample_apps: bool.default(false),
  sources_path: z.string().default(path.join(PROJECT_ROOT, "config", "sources.yaml")),
  playbook_path: z.string().default(path.join(PROJECT_ROOT, "config", "playbook.yaml")),
});

export type Settings = z.infer<typeof SettingsSchema>;

/** Settings from the environment (after loading .env), with explicit overrides on top. */
export function loadSettings(overrides: Partial<Settings> = {}, env: NodeJS.ProcessEnv = process.env): Settings {
  const fromEnv: Record<string, string> = {};
  for (const key of Object.keys(SettingsSchema.shape)) {
    const value = env[key.toUpperCase()];
    if (value !== undefined) fromEnv[key] = value;
  }
  return SettingsSchema.parse({ ...fromEnv, ...overrides });
}

/** Makes SRC_*_SECRET etc. from the repository's .env available (never overrides real env vars). */
export function loadDotenv(): void {
  dotenv.config({ path: path.join(PROJECT_ROOT, ".env"), quiet: true } as dotenv.DotenvConfigOptions);
}

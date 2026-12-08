/** Source Registry: reads config/sources.yaml and checks it at startup. */

import fs from "node:fs";
import YAML from "yaml";
import { z } from "zod";

export class RegistryError extends Error {
  name = "RegistryError";
}

export const SourceSchema = z
  .object({
    id: z.string(),
    name: z.string().default(""), // shown on the dashboard, e.g. "Azure prod"; defaults to the id
    type: z.enum(["azure_monitor", "cloudwatch", "datadog", "generic"]),
    service: z.string(),
    owner_team: z.string(),
    // The env var holding the webhook's HMAC secret. A source the app polls itself (no webhook) has none.
    secret_env: z.string().optional(),
    // mock: scenario files; azure_logs: live Azure Monitor Logs (KQL); real: not built yet.
    connector: z.enum(["mock", "real", "azure_logs"]).default("mock"),
    scenario: z.string().nullable().default(null),
  })
  .strict()
  .refine((s) => s.connector !== "mock" || !!s.scenario, "'scenario' is required when connector is 'mock'")
  .refine((s) => !!s.secret_env || s.connector === "azure_logs", "'secret_env' is required (only a polled source, connector 'azure_logs', has no webhook)");
export type Source = z.infer<typeof SourceSchema>;

export class Registry {
  readonly sources: Map<string, Source>;
  private readonly secrets: Map<string, string>;

  constructor(sources: Source[], env: Record<string, string | undefined> = process.env) {
    this.sources = new Map(sources.map((s) => [s.id, s]));
    if (this.sources.size !== sources.length) throw new RegistryError("sources.yaml has duplicate source ids");
    const withSecret = sources.filter((s) => s.secret_env);
    const missing = withSecret.filter((s) => !env[s.secret_env!]).map((s) => s.secret_env);
    if (missing.length) throw new RegistryError(`missing secret env vars: ${missing.join(", ")}`);
    this.secrets = new Map(withSecret.map((s) => [s.id, env[s.secret_env!] as string]));
  }

  get(sourceId: string): Source | undefined {
    return this.sources.get(sourceId);
  }

  nameOf(sourceId: string): string {
    const source = this.sources.get(sourceId);
    return source ? source.name || source.id : sourceId;
  }

  /** False for a source the app polls itself: it has no secret, so nothing can be posted to it. */
  acceptsWebhooks(sourceId: string): boolean {
    return this.secrets.has(sourceId);
  }

  secretFor(sourceId: string): string {
    const secret = this.secrets.get(sourceId);
    if (secret === undefined) throw new RegistryError(`no webhook secret for source ${sourceId}`);
    return secret;
  }
}

export function loadRegistry(file: string, env: Record<string, string | undefined> = process.env): Registry {
  let sources: Source[];
  try {
    const data = YAML.parse(fs.readFileSync(file, "utf8"));
    sources = z.array(SourceSchema).parse(data.sources);
  } catch (e) {
    throw new RegistryError(`invalid source registry ${file}: ${(e as Error).message}`);
  }
  return new Registry(sources, env);
}

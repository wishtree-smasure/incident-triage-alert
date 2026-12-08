import type { Source } from "../registry.js";
import type { Settings } from "../settings.js";
import { AzureConnector, azureLogsClient } from "./azure.js";
import type { Connector } from "./base.js";
import { MockConnector } from "./mock.js";

export type { Connector } from "./base.js";

/** The connector for an alert's source. Datadog and AWS connectors are not built yet. */
export function connectorFor(source: Source, alertFiredAt: Date, settings: Settings): Connector {
  if (source.connector === "mock") return new MockConnector(source.scenario!, alertFiredAt);
  if (source.connector === "azure_logs") return new AzureConnector(azureLogsClient(settings));
  throw new Error(`connector "${source.connector}" for source ${source.id} is not available yet; use connector: mock`);
}

import type { Source } from "../registry.js";
import type { Connector } from "./base.js";
import { MockConnector } from "./mock.js";

export type { Connector } from "./base.js";

/** The connector for an alert's source. Real connectors (Datadog, Azure, AWS) are not built yet. */
export function connectorFor(source: Source, alertFiredAt: Date): Connector {
  if (source.connector === "mock") return new MockConnector(source.scenario!, alertFiredAt);
  throw new Error(`connector "${source.connector}" for source ${source.id} is not available yet; use connector: mock`);
}

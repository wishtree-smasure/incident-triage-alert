/** HIDE_SAMPLE_APPS: the sample applications are left out of both tabs; everything else is shown. */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSettings } from "../src/settings.js";
import { SAMPLE_APPS } from "../src/trafficgen.js";
import { loadSamples, makeApp, postSigned, type TestApp } from "./helpers.js";

const FIRED = "2026-11-20T06:00:00Z";
const calls = (app: string) => Array.from({ length: 12 }, (_, i) => ({ app, method: "GET", path: "/owners", status: 200, duration_ms: 20, time: `2026-11-20T06:${String(i).padStart(2, "0")}:00Z` }));

/** A sample-shop alert and a petclinic alert, and API calls for both. Returns the two alert ids. */
async function fill(app: TestApp): Promise<[string, string]> {
  const sample = (await postSigned(app, "inhouse-app", { title: "Checkout failed", service: "sample-shop", severity: "SEV1", fired_at: FIRED })).json().investigation_id;
  const real = (await postSigned(app, "inhouse-app", { title: "Owner lookup is slow", service: "petclinic", fired_at: FIRED })).json().investigation_id;
  expect((await postSigned(app, "inhouse-app", { calls: [...calls("sample-shop"), ...calls("petclinic")] }, { endpoint: "requests" })).statusCode).toBe(202);
  return [sample, real];
}

it("the sample applications are the sample shop and every application of the sample alerts", () => {
  expect([...SAMPLE_APPS].sort()).toEqual(["auth-gateway", "billing-service", "checkout-api", "notification-service", "orders-service", "reporting-service", "sample-shop"]);
  const text = JSON.stringify(loadSamples());
  for (const service of text.match(/service:([a-z-]+)/g) ?? []) expect(SAMPLE_APPS.has(service.slice("service:".length)), service).toBe(true);
});

it("is off unless asked for", () => {
  expect(loadSettings({}, {}).hide_sample_apps).toBe(false);
  expect(loadSettings({}, { HIDE_SAMPLE_APPS: "true" }).hide_sample_apps).toBe(true);
});

describe("with HIDE_SAMPLE_APPS", () => {
  let app: TestApp;
  let sampleId: string;
  beforeAll(async () => {
    app = await makeApp({ hide_sample_apps: true });
    [sampleId] = await fill(app);
  });
  afterAll(() => app.close());

  it("the Alerts tab lists only the other applications, also among the show stoppers and in the counts", async () => {
    const page = (await app.inject("/")).body;
    expect(page).toContain("Owner lookup is slow");
    expect(page).toContain("petclinic");
    expect(page).not.toContain("Checkout failed");
    expect(page).not.toContain("sample-shop");
    expect((await app.inject("/?partial=1")).body).not.toContain("sample-shop"); // the part the page updates itself with
  });

  it("the API analysis tab lists only the other applications", async () => {
    const page = (await app.inject("/?view=analysis")).body;
    expect(page).toContain('data-peek="petclinic"');
    expect(page).not.toContain("sample-shop");
    const asked = (await app.inject("/?view=analysis&app=sample-shop")).body; // an old link
    expect(asked).not.toContain("Traffic over time");
  });

  it("nothing is deleted: the alert is still saved and its own page still opens", async () => {
    expect(app.state.store.get(sampleId)).toBeDefined();
    expect(app.state.traffic.apps()).toEqual(["petclinic", "sample-shop"]);
    expect((await app.inject(`/investigations/${sampleId}`)).statusCode).toBe(200);
  });
});

it("without it, every application is shown", async () => {
  const app = await makeApp();
  await fill(app);
  expect((await app.inject("/")).body).toContain("Checkout failed");
  expect((await app.inject("/?view=analysis")).body).toContain('data-peek="sample-shop"');
  await app.close();
});

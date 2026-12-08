/** Times are stored in UTC and shown in Indian time. */

import { describe, expect, it } from "vitest";
import { local, localHour, zone } from "../src/localtime.js";

describe("Indian time", () => {
  it("is 5 hours 30 minutes ahead of UTC", () => {
    expect(zone).toEqual({ label: "IST", offsetMin: 330 });
    expect(local(new Date("2026-12-07T18:45:10Z")).toISOString()).toBe("2026-12-08T00:15:10.000Z"); // read with getUTC*
  });

  it("the hour of the day follows the Indian clock, also across midnight and before 1970", () => {
    const hour = (iso: string) => localHour(new Date(iso));
    expect([hour("2026-12-07T00:00:00Z"), hour("2026-12-07T07:29:59Z"), hour("2026-12-07T07:30:00Z")]).toEqual([5, 12, 13]);
    expect([hour("2026-12-07T18:29:59Z"), hour("2026-12-07T18:30:00Z")]).toEqual([23, 0]);
    expect(hour("1969-12-31T18:00:00Z")).toBe(23);
  });
});

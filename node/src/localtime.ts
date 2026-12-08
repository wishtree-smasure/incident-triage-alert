/**
 * The time zone people read. Times are stored and exchanged in UTC (database, webhooks, the AI
 * agent's tools); everything a page shows is converted here, to Indian Standard Time.
 *
 * A fixed offset is enough: India has one time zone and no daylight saving.
 */

export const zone = { label: "IST", offsetMin: 330 };

/** Change the zone that is shown (the golden test files were made in UTC). */
export function setZone(label: string, offsetMin: number): void {
  zone.label = label;
  zone.offsetMin = offsetMin;
}

/** The same moment as a Date whose getUTC* methods give the local clock reading. */
export const local = (d: Date): Date => new Date(d.getTime() + zone.offsetMin * 60_000);

const DAY_MS = 86_400_000;

/** Hour of the day (0-23) on the local clock. Plain arithmetic: the analysis calls it for every API call. */
export function localHour(d: Date): number {
  const ms = (d.getTime() + zone.offsetMin * 60_000) % DAY_MS;
  return Math.floor((ms < 0 ? ms + DAY_MS : ms) / 3_600_000);
}

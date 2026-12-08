/** Keeps the most recent API calls for the API analysis tab: in memory, and in the database if one is set. */

import type { Database } from "./db.js";
import type { ApiCall } from "./models.js";

export const MAX_CALLS = 200_000; // oldest calls are dropped first

export class TrafficStore {
  /** Every kept call, oldest first. Change it only through add() and load(): they keep the per-app lists in step. */
  calls: ApiCall[] = [];
  /** Bumped on every change, so cached analysis knows when to recompute. */
  version = 0;
  // The same calls per application (each list oldest first), so the analysis never has to sort
  // 200,000 calls into applications again, and one application's new calls leave the others' results valid.
  private readonly byApp = new Map<string, ApiCall[]>();
  private readonly versions = new Map<string, number>();

  constructor(
    readonly maxCalls: number = MAX_CALLS,
    readonly db: Database | null = null,
  ) {}

  async load(): Promise<this> {
    if (this.db) this.calls = await this.db.loadCalls(this.maxCalls);
    this.byApp.clear();
    this.index(this.calls);
    this.version++;
    return this;
  }

  async add(calls: ApiCall[]): Promise<void> {
    for (const c of calls) this.calls.push(c); // not push(...calls): a big batch would overflow the argument limit
    this.index(calls);
    const extra = this.calls.length - this.maxCalls;
    if (extra > 0) {
      // The oldest calls overall are also the oldest of their own application.
      const dropped = new Map<string, number>();
      for (const c of this.calls.splice(0, extra)) dropped.set(c.app, (dropped.get(c.app) ?? 0) + 1);
      for (const [app, n] of dropped) {
        const list = this.byApp.get(app)!;
        list.splice(0, n);
        if (!list.length) this.byApp.delete(app);
        this.touch(app);
      }
    }
    this.version++;
    if (this.db) await this.db.addCalls(calls, this.maxCalls);
  }

  /** One application's calls, oldest first. The list is the store's own: read it, do not change it. */
  forApp(app: string): ApiCall[] {
    return this.byApp.get(app) ?? [];
  }

  apps(): string[] {
    return [...this.byApp.keys()].sort();
  }

  /** Goes up whenever this application's calls change (added, or dropped as the oldest). */
  versionOf(app: string): number {
    return this.versions.get(app) ?? 0;
  }

  private touch(app: string): void {
    this.versions.set(app, (this.versions.get(app) ?? 0) + 1);
  }

  private index(calls: ApiCall[]): void {
    const touched = new Set<string>();
    for (const c of calls) {
      let list = this.byApp.get(c.app);
      if (!list) this.byApp.set(c.app, (list = []));
      list.push(c);
      touched.add(c.app);
    }
    for (const app of touched) this.touch(app);
  }
}

// Decides when each service is probed next. Tiers come from "tiers" in config/overrides.json.

export const TIER_INTERVAL_MS = { critical: 60_000, standard: 180_000, demo: 300_000 };
const RETRY_INTERVAL_MS = 60_000;
const JITTER = 0.15;

export function tierOf(host, tiers = {}) {
  return Object.keys(TIER_INTERVAL_MS).find((tier) => tiers[tier]?.includes(host)) ?? 'standard';
}

export class Schedule {
  #next = new Map();
  #now;
  #random;

  constructor({ now = Date.now, random = Math.random } = {}) {
    this.#now = now;
    this.#random = random;
  }

  /** Services whose time has come. A service seen for the first time is always due. */
  due(services) {
    const now = this.#now();
    return services.filter((s) => (this.#next.get(s.url) ?? 0) <= now);
  }

  /** Plans the next probe. A service that is not reachable is retried every minute, whatever its tier. */
  record(service, status) {
    const interval =
      status === 'offline'
        ? Math.min(RETRY_INTERVAL_MS, TIER_INTERVAL_MS[service.tier])
        : TIER_INTERVAL_MS[service.tier];
    // The first delay is random over the whole interval, so services that start together do not stay together.
    const factor = this.#next.has(service.url) ? 1 - JITTER + 2 * JITTER * this.#random() : this.#random();
    this.#next.set(service.url, this.#now() + interval * factor);
  }

  /** Forgets services that no longer exist. */
  keep(services) {
    const urls = new Set(services.map((s) => s.url));
    for (const url of this.#next.keys()) if (!urls.has(url)) this.#next.delete(url);
  }
}

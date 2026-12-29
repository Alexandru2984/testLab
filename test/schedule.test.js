import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Schedule, tierOf, TIER_INTERVAL_MS } from '../src/schedule.js';

const services = [
  { url: 'https://shop', host: 'shop', tier: 'critical' },
  { url: 'https://admin', host: 'admin', tier: 'standard' },
  { url: 'https://demo', host: 'demo', tier: 'demo' },
];

// Runs the schedule in simulated time and returns how often each service was probed.
function simulate(seconds, statusAt = () => 'online') {
  let now = 0;
  let seed = 1;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const schedule = new Schedule({ now: () => now, random });
  const probes = { shop: [], admin: [], demo: [] };
  for (; now < seconds * 1000; now += 10_000) {
    for (const s of schedule.due(services)) {
      probes[s.host].push(now / 1000);
      schedule.record(s, statusAt(s.host, now / 1000));
    }
  }
  return probes;
}
const largestGap = (times) => Math.max(...times.slice(1).map((t, i) => t - times[i]));

test('every service is probed at once after a start, then at the interval of its tier', () => {
  const probes = simulate(24 * 3600);
  for (const [host, tier] of [['shop', 'critical'], ['admin', 'standard'], ['demo', 'demo']]) {
    const interval = TIER_INTERVAL_MS[tier] / 1000;
    assert.equal(probes[host][0], 0);
    // Jitter is at most 15 %, and the scheduler wakes every 10 s.
    assert.ok(largestGap(probes[host]) <= interval * 1.15 + 10, `${host}: gap ${largestGap(probes[host])} s`);
    const expected = (24 * 3600) / interval;
    assert.ok(probes[host].length > expected * 0.85 && probes[host].length < expected * 1.1, `${host}: ${probes[host].length}`);
  }
});

test('a demo that goes down is retried every minute until it recovers', () => {
  const down = (host, t) => (host === 'demo' && t >= 3600 && t < 7200 ? 'offline' : 'online');
  const during = simulate(3 * 3600, down).demo.filter((t) => t >= 3600 && t < 7200);
  assert.ok(during.length >= 45, `${during.length} probes in an hour of downtime`);
  assert.ok(largestGap(during) <= 80);
});

test('removed services are forgotten and unknown hosts are standard', () => {
  const schedule = new Schedule({ now: () => 1000 });
  schedule.record(services[0], 'online');
  assert.deepEqual(schedule.due(services).map((s) => s.host), ['admin', 'demo']);
  schedule.keep([]);
  assert.equal(schedule.due(services).length, 3);
  assert.equal(tierOf('new.example', { critical: ['shop'] }), 'standard');
});

test('the configured tiers are valid and no host is in two of them', () => {
  const { tiers } = JSON.parse(readFileSync(new URL('../config/overrides.json', import.meta.url), 'utf8'));
  const hosts = Object.values(tiers).flat();
  assert.deepEqual(Object.keys(tiers).filter((t) => !(t in TIER_INTERVAL_MS)), []);
  assert.equal(new Set(hosts).size, hosts.length);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initHistory, recordChecks, getSparkline, getSummary24h } from '../src/history.js';

test('uptime counts time, not samples, and tolerates a gap in the history', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'testlab-'));
  try {
    initHistory(path.join(dir, 'history.db'));
    const minute = 60_000;
    const start = Date.now() - 20 * 60 * minute;
    const record = (at, status) => recordChecks([{ host: 'demo', status, latency: 20, httpStatus: 200 }], start + at * minute);
    // 10 hours: one probe every 5 minutes, except one per minute during a 30-minute outage.
    for (let m = 0; m < 600; m += 5) if (m < 300 || m >= 330) record(m, 'online');
    for (let m = 300; m < 330; m++) record(m, 'offline');

    const { total, uptimePct, avgLatency24h } = getSummary24h().get('demo');
    assert.equal(total, 114 + 30);
    assert.equal(avgLatency24h, 20);
    // 570 of 600 minutes, plus 5 credited after the last probe (the 10-minute limit). By samples it would be 79 %.
    assert.ok(Math.abs(uptimePct - 95) < 0.2, `${uptimePct} %`);

    // The newest samples, oldest first.
    const times = getSparkline('demo', 3).map((sample) => (sample.checked_at - start) / minute);
    assert.deepEqual(times, [585, 590, 595]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

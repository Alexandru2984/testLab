import http from 'node:http';
import https from 'node:https';

const DEFAULT_TIMEOUT_MS = 6000;
const SLOW_THRESHOLD_MS = 1500;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_BATCH_JITTER_MS = 200;

export function isExpectedStatus(status, expectedStatuses = null) {
  if (!Number.isInteger(status) || status <= 0) return false;
  if (Array.isArray(expectedStatuses) && expectedStatuses.length > 0) {
    return expectedStatuses.includes(status);
  }
  return status >= 200 && status < 400;
}

function classify(latencyMs, ok) {
  if (!ok) return 'offline';
  if (latencyMs >= SLOW_THRESHOLD_MS) return 'slow';
  return 'online';
}

function isSafeHttpUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeLocalLoopback(
  { host, listenPort = 443, listenSsl = true, path = '/', expectedStatuses = null },
  { timeoutMs = DEFAULT_TIMEOUT_MS, method = 'GET' } = {}
) {
  return new Promise((resolve) => {
    const start = Date.now();
    const transport = listenSsl ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const reqOpts = {
      hostname: '127.0.0.1',
      port: listenPort,
      path: path.startsWith('/') ? path : `/${path}`,
      method,
      timeout: timeoutMs,
      headers: {
        Host: host,
        'User-Agent': 'MicuTestLab/1.0 (+https://test.micutu.com)',
        Accept: '*/*',
        Connection: 'close',
      },
    };
    if (listenSsl) {
      reqOpts.servername = host;
      reqOpts.rejectUnauthorized = false;
    }

    const req = transport.request(reqOpts, (res) => {
      res.resume();
      const latency = Date.now() - start;
      const status = res.statusCode || 0;
      finish({
        ok: isExpectedStatus(status, expectedStatuses),
        status,
        latency,
      });
    });

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('timeout'), { name: 'AbortError' }));
    });

    req.on('error', (err) => {
      const latency = Date.now() - start;
      const reason =
        err?.name === 'AbortError' ? 'timeout' : err?.code || err?.message || 'network_error';
      finish({ ok: false, status: 0, latency, reason });
    });

    req.end();
  });
}

async function probeExternal(url, { timeoutMs = DEFAULT_TIMEOUT_MS, method = 'GET', expectedStatuses = null } = {}) {
  if (!isSafeHttpUrl(url)) {
    return { ok: false, status: 0, latency: 0, reason: 'invalid_url' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const res = await fetch(url, {
      method,
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'User-Agent': 'MicuTestLab/1.0 (+https://test.micutu.com)',
        Accept: '*/*',
      },
    });
    const latency = Date.now() - start;
    return { ok: isExpectedStatus(res.status, expectedStatuses), status: res.status, latency };
  } catch (err) {
    const latency = Date.now() - start;
    const reason =
      err?.name === 'AbortError' ? 'timeout' : err?.code || err?.message || 'network_error';
    return { ok: false, status: 0, latency, reason };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkService(service, opts = {}) {
  const expectedStatuses = service.expectedStatuses || null;
  const useInternal =
    service.probeMode !== 'external' &&
    service.source === 'nginx' &&
    typeof service.host === 'string' &&
    service.host.length > 0;

  let result;
  if (useInternal) {
    let probePath = service.healthPath || '/';
    if (service.health && isSafeHttpUrl(service.health)) {
      const u = new URL(service.health);
      probePath = `${u.pathname}${u.search}`;
    }
    const targetSpec = {
      host: service.host,
      listenPort: service.listenPort || 443,
      listenSsl: service.listenSsl !== false,
      path: probePath,
      expectedStatuses,
    };
    result = await probeLocalLoopback(targetSpec, opts);
    if (!result.ok && result.status === 0) {
      const retry = await probeLocalLoopback(targetSpec, { ...opts, method: 'HEAD' });
      if (retry.ok) result = retry;
    }
  } else {
    const target = service.health || service.url;
    result = await probeExternal(target, { ...opts, expectedStatuses });

    if (!result.ok && result.status === 404 && service.health && service.health !== service.url) {
      result = await probeExternal(service.url, { ...opts, expectedStatuses });
    }

    if (!result.ok && result.status === 0) {
      const retry = await probeExternal(service.url, { ...opts, method: 'HEAD', expectedStatuses });
      if (retry.ok) result = retry;
    }
  }

  const status = classify(result.latency, result.ok);
  return {
    name: service.name,
    url: service.url,
    stack: service.stack || 'Other',
    description: service.description || '',
    status,
    httpStatus: result.status,
    latency: result.latency,
    reason: result.reason,
    checkedAt: new Date().toISOString(),
  };
}

export async function checkAll(services, opts = {}) {
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  const maxBatchJitterMs = Math.max(0, opts.batchJitterMs ?? DEFAULT_BATCH_JITTER_MS);
  const results = new Array(services.length);

  for (let i = 0; i < services.length; i += concurrency) {
    const slice = services.slice(i, i + concurrency);
    const batch = await Promise.all(slice.map((s) => checkService(s, opts)));
    for (let j = 0; j < batch.length; j++) {
      results[i + j] = batch[j];
    }
    if (i + concurrency < services.length && maxBatchJitterMs > 0) {
      const delay = 50 + Math.floor(Math.random() * maxBatchJitterMs);
      await sleep(delay);
    }
  }

  return results;
}

export function summarize(results) {
  const total = results.length;
  const online = results.filter((r) => r.status === 'online').length;
  const slow = results.filter((r) => r.status === 'slow').length;
  const offline = results.filter((r) => r.status === 'offline').length;
  const reachable = results.filter((r) => r.status !== 'offline');
  const avgLatency =
    reachable.length === 0
      ? 0
      : Math.round(reachable.reduce((a, r) => a + r.latency, 0) / reachable.length);
  return { total, online, slow, offline, unknown: total - online - slow - offline, avgLatency };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isExpectedStatus, checkService, checkAll } from '../src/healthcheck.js';

test('isExpectedStatus defaults to 2xx/3xx and respects explicit expectedStatuses', () => {
  assert.equal(isExpectedStatus(200), true);
  assert.equal(isExpectedStatus(301), true);
  assert.equal(isExpectedStatus(302), true);
  assert.equal(isExpectedStatus(404), false);
  assert.equal(isExpectedStatus(401), false);
  assert.equal(isExpectedStatus(403), false);
  assert.equal(isExpectedStatus(500), false);
  assert.equal(isExpectedStatus(401, [200, 401]), true);
  assert.equal(isExpectedStatus(403, [200, 403]), true);
  assert.equal(isExpectedStatus(404, [200, 401]), false);
});

test('checkService probes nginx services via loopback with Host header and custom healthPath', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ host: req.headers.host, url: req.url, ua: req.headers['user-agent'] });
    if (req.url === '/.well-known/mta-sts.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('version: STSv1');
    } else if (req.url === '/auth') {
      res.writeHead(401);
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const services = [
      {
        name: 'MTA-STS',
        host: 'mta-sts.micutu.com',
        url: 'https://mta-sts.micutu.com',
        source: 'nginx',
        listenPort: port,
        listenSsl: false,
        healthPath: '/.well-known/mta-sts.txt',
      },
      {
        name: 'Protected',
        host: 'lua.micutu.com',
        url: 'https://lua.micutu.com',
        source: 'nginx',
        listenPort: port,
        listenSsl: false,
        healthPath: '/auth',
        expectedStatuses: [200, 401],
      },
      {
        name: 'Missing',
        host: 'broken.micutu.com',
        url: 'https://broken.micutu.com',
        source: 'nginx',
        listenPort: port,
        listenSsl: false,
        healthPath: '/missing',
      },
    ];

    const results = await checkAll(services, { concurrency: 2, batchJitterMs: 0 });
    assert.equal(results[0].status, 'online');
    assert.equal(results[0].httpStatus, 200);
    assert.equal(results[1].status, 'online');
    assert.equal(results[1].httpStatus, 401);
    assert.equal(results[2].status, 'offline');
    assert.equal(results[2].httpStatus, 404);
    assert.equal(seen.length, 3);
    assert.equal(seen[0].host, 'mta-sts.micutu.com');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

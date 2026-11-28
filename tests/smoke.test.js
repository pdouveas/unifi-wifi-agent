// Smoke test: starts the whole agent against the simulated controller and checks the main features end to end.
// No real controller, Claude or Discord is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
let child;
let output = '';

const api = (p, opts = {}) => fetch(base + p, { ...opts, headers: { 'X-Wifi-Agent': '1', ...(opts.headers || {}) } });

before(async () => {
  child = spawn(process.execPath, ['src/index.js', '--mock'], {
    cwd: root,
    env: {
      ...process.env,
      DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-agent-smoke-')),
      WEB_PORT: String(port),
      POLL_SECONDS: '1',
      ANTHROPIC_API_KEY: '',
      DISCORD_BOT_TOKEN: '',
      DISCORD_CHANNEL_ID: '',
      WEB_PASSWORD: '',
      RATE_LIMIT_PER_MINUTE: '200',
    },
  });
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  // wait until the dashboard answers and the first data has been collected
  for (let i = 0; i < 60; i++) {
    try {
      const s = await (await api('/api/status')).json();
      if (s.lastCollect) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('agent did not start:\n' + output);
});

after(() => child?.kill());

test('dashboard and status respond', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  const s = await (await api('/api/status')).json();
  assert.equal(s.mock, true);
  assert.match(s.version, /^\d+\.\d+\.\d+$/);
});

test('access points are read from the (simulated) controller', async () => {
  const aps = await (await api('/api/aps')).json();
  assert.equal(aps.length, 3);
  assert.ok(aps.every((a) => a.radios.length === 2));
});

test('analysis creates proposals that can be approved and rejected', async () => {
  const r = await (await api('/api/analyze', { method: 'POST' })).json();
  assert.ok(Array.isArray(r.created), JSON.stringify(r));
  const proposals = await (await api('/api/proposals')).json();
  const pending = proposals.filter((p) => p.status === 'pending');
  assert.ok(pending.length >= 1, 'expected at least one proposal on the noisy mock network');
  const approved = await (await api(`/api/proposals/${pending[0].id}/approve`, { method: 'POST' })).json();
  assert.equal(approved.status, 'approved');
  if (pending[1]) {
    const rejected = await (await api(`/api/proposals/${pending[1].id}/reject`, { method: 'POST' })).json();
    assert.equal(rejected.status, 'rejected');
  }
});

test('actions without the dashboard header or from another site are refused', async () => {
  assert.equal((await fetch(base + '/api/analyze', { method: 'POST' })).status, 403);
  const cross = await fetch(base + '/api/analyze', { method: 'POST', headers: { 'X-Wifi-Agent': '1', Origin: 'http://evil.example' } });
  assert.equal(cross.status, 403);
  // fetch() is not allowed to change the Host header, so use the lower-level http module for this check
  const rebindingStatus = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/status', headers: { Host: 'attacker.example.com' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(rebindingStatus, 421);
});

test('reconnect works', async () => {
  const r = await (await api('/api/reconnect', { method: 'POST' })).json();
  assert.equal(r.controller, 'connected');
});

// Keep this test LAST: once the limit is reached, further requests from this address are refused for a minute.
test('a flood of requests is rate-limited', async () => {
  const first = await api('/api/status');
  assert.ok(first.headers.get('ratelimit'), 'responses should carry a RateLimit header');
  const statuses = await Promise.all(Array.from({ length: 250 }, () => api('/api/status').then((r) => r.status)));
  const limited = statuses.filter((s) => s === 429).length;
  assert.ok(limited > 0, `expected some 429 responses, got ${limited}`);
  const body = await (await api('/api/status')).json();
  assert.match(body.error, /Too many requests/);
  // the Docker health check is never limited
  assert.equal((await fetch(base + '/healthz')).status, 200);
});

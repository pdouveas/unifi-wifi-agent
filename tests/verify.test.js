// Verification against the network's natural day-to-day swing: better only if bigger than the swing, worse if
// bigger than half of it, otherwise "inconclusive" (kept, and counted like "no measurable change").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-agent-verify-'));
process.env.ANTHROPIC_API_KEY = '';
process.env.DISCORD_BOT_TOKEN = '';

const { db, now, getProposal } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { compare, naturalSwing, executorTick } = await import('../src/executor.js');
const { channelHistory } = await import('../src/analyzer/index.js');

const base = { satisfaction: 90, retry_pct: 30.8, interference: 20, cu_total: 40, avg_rate: 50, busy_samples: 100 };

test('the default verification period is a full day', () => {
  assert.equal(config.agent.verifyHours, 24);
});

test('without a known swing, verdicts work as before', () => {
  assert.equal(compare(base, { ...base, retry_pct: 9 }).verdict, 'better');
  assert.equal(compare(base, { ...base, retry_pct: 37 }).verdict, 'worse');
});

test('an improvement smaller than the natural swing is inconclusive, a bigger one counts', () => {
  const after_ = { ...base, retry_pct: 9 }; // like #4: retries 30.8% → 9%
  const bigSwing = { retry_pct: 25 };
  const smallSwing = { retry_pct: 3 };
  const r = compare(base, after_, { noise: bigSwing });
  assert.equal(r.verdict, 'inconclusive');
  assert.match(r.unclear[0], /normal day-to-day swing ±25/);
  assert.equal(compare(base, after_, { noise: smallSwing }).verdict, 'better');
});

test('getting worse is acted on sooner: half the swing is enough', () => {
  const swing = { retry_pct: 12 };
  assert.equal(compare(base, { ...base, retry_pct: 38.8 }, { noise: swing }).verdict, 'worse'); // +8 > 6
  // +5.2: past the +5 threshold but under half the swing (6). (Not 35.8: 35.8 − 30.8 is 4.999… in floating point.)
  assert.equal(compare(base, { ...base, retry_pct: 36 }, { noise: swing }).verdict, 'inconclusive');
});

test('natural swing is measured between two days without changes', () => {
  const day1 = { ...base, retry_pct: 40 };
  const day2 = { ...base, retry_pct: 25 };
  assert.equal(naturalSwing(day1, day2).retry_pct, 15);
  assert.equal(naturalSwing({ busy_samples: 3 }, day2), null, 'not enough data on the control day');
});

// ---- the whole verification, through the executor, on three days of history ----
const AP = 'aa:bb:cc:00:00:01';
const saved = { ...config.agent };
before(() => { config.agent.smartDeviceMode2g = true; });
after(() => Object.assign(config.agent, saved));

function samplesAround(centre, retry) {
  const ins = db.prepare(`INSERT INTO radio_samples (ts, ap_mac, ap_name, band, channel, width, cu_total, cu_self,
    interference, num_sta, satisfaction, retry_pct, avg_rate) VALUES (?, ?, 'U6+', 'ng', 6, 20, 40, 10, 20, 8, 90, ?, 50)`);
  for (let i = -50; i < 50; i++) ins.run(centre + i * 60_000, AP, retry);
}

test('a real verification: retries 20% → 8% on a network that swings 20 points by itself → inconclusive, then settled', async () => {
  const appliedAt = now() - 25 * 3600_000; // applied 25 h ago, so it is due for verification
  const start = appliedAt + 10 * 60_000; // the first 10 minutes after a change are ignored
  const len = now() - start;
  samplesAround(start - 1.5 * len, 40); // control day: 40 % retries
  samplesAround(start - 0.5 * len, 20); // day before the change: 20 % → natural swing 20 points
  samplesAround(start + 0.5 * len, 8); // day after the change: 8 % → 12 points better, but within the swing
  const id = Number(db.prepare(`INSERT INTO proposals (created_at, status, source, ap_mac, ap_name, band, change_json,
      previous_json, title, decided_by, applied_at) VALUES (?, 'verifying', 'ai', ?, 'U6+', 'ng', '{"channel":6}',
      '{"channel":1}', 'U6+ · 2.4 GHz: channel 1 → 6', 'test', ?)`).run(appliedAt, AP, appliedAt).lastInsertRowid);

  await executorTick({ getAccessPoints: async () => [], getClients: async () => [], getNeighbors: async () => [],
    getAvailableChannels: async () => null, applyRadioChange: async () => ({}) });

  const p = getProposal(id);
  assert.equal(p.status, 'kept');
  assert.equal(p.result.verdict, 'inconclusive');
  assert.equal(p.result.noise.retry_pct, 20);
  // ...and the no-ping-pong rule now leaves this channel alone
  assert.equal(channelHistory(AP, 'ng').settled?.id, id);
});

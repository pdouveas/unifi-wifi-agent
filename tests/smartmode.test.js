// Smart-device mode for 2.4 GHz: sustained problems only, never lower power, judge without speed,
// long cooldown, and the same rules enforced on Claude's proposals by the safety rules.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-agent-smart-'));
process.env.ANTHROPIC_API_KEY = '';
process.env.DISCORD_BOT_TOKEN = '';
process.env.SMART_DEVICE_MODE_2G = 'true';

const { db, now } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { live, badDays } = await import('../src/collector.js');
const { runRules } = await import('../src/analyzer/rules.js');
const { validate, cooldownHoursFor } = await import('../src/analyzer/index.js');
const { compare } = await import('../src/executor.js');

const AP = 'aa:bb:cc:00:00:01';
const available = { ng: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], na: [36, 40, 44, 48, 149, 153, 157, 161], na_dfs: [] };

/** Fill the history with `days` days of 2.4 GHz samples; the first `bad` days congested (30 % retries). */
function history(days, bad) {
  db.exec('DELETE FROM radio_samples');
  const ins = db.prepare(`INSERT INTO radio_samples (ts, ap_mac, ap_name, band, channel, width, cu_total, cu_self,
    interference, num_sta, satisfaction, retry_pct) VALUES (?, ?, 'AP', 'ng', 1, 20, 30, 10, 20, 8, 90, ?)`);
  const t0 = now() - days * 86400_000;
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < 100; i++) ins.run(t0 + d * 86400_000 + i * 60_000 + 60_000, AP, d < bad ? 30 : 5);
  }
}

const radio24 = (badDaysCount) => ({
  ap_mac: AP, ap_name: 'AP', band: 'ng', channel: 1, width: 20, tx_power_mode: 'high', locked: false,
  stats: { cu_total: 60, interference: 40, num_sta: 8, retry_pct: 30, busy_samples: 500, bad_days: badDaysCount },
});
const strongNeighbourOnCh1 = [{ band: 'ng', channel: 1, width: 20, signal: -50, essid: 'Neighbour' }];

beforeEach(() => {
  config.agent.smartDeviceMode2g = true;
  db.exec('DELETE FROM proposals');
});

test('bad days are counted per 24 h, and only days with enough data count', () => {
  history(7, 2);
  assert.deepEqual(badDays(AP, 'ng', 7), { bad: 2, judged: 7 });
  history(7, 5);
  assert.deepEqual(badDays(AP, 'ng', 7), { bad: 5, judged: 7 });
  db.exec('DELETE FROM radio_samples');
  assert.deepEqual(badDays(AP, 'ng', 7), { bad: 0, judged: 0 });
});

test('rule engine: a short 2.4 GHz problem does not trigger a channel change, a lasting one does', () => {
  const short = runRules({ radios: [radio24(1)], neighbors: strongNeighbourOnCh1, available, apCount: 1 });
  assert.equal(short.candidates.length, 0);
  const lasting = runRules({ radios: [radio24(3)], neighbors: strongNeighbourOnCh1, available, apCount: 1 });
  assert.ok([6, 11].includes(lasting.candidates[0]?.change.channel), JSON.stringify(lasting.candidates));
});

test('rule engine: without smart-device mode, a 2.4 GHz problem is acted on right away', () => {
  config.agent.smartDeviceMode2g = false;
  const r = runRules({ radios: [radio24(0)], neighbors: strongNeighbourOnCh1, available, apCount: 1 });
  assert.equal(r.candidates.length, 1);
});

test('2.4 GHz cooldown is 14 days in smart-device mode, 5 GHz keeps the normal cooldown', () => {
  assert.equal(cooldownHoursFor('ng'), 336);
  assert.equal(cooldownHoursFor('na'), config.agent.cooldownHours);
  config.agent.smartDeviceMode2g = false;
  assert.equal(cooldownHoursFor('ng'), config.agent.cooldownHours);
});

// The safety rules must block the same things when Claude proposes them
function setupLive() {
  live.aps = [{ mac: AP, name: 'AP', state: 1, radios: [
    { band: 'ng', channel: 1, width: 20, tx_power_mode: 'high' },
    { band: 'na', channel: 36, width: 80, tx_power_mode: 'medium' },
  ] }];
  live.channels = available;
}
const ctx = () => ({ plan: new Map() });

test('safety rules: Claude may not lower 2.4 GHz power in smart-device mode', () => {
  setupLive();
  history(7, 7);
  const problem = validate({ ap_mac: AP, band: 'ng', change: { tx_power_mode: 'medium' } }, ctx());
  assert.match(problem, /never lowered/);
  // raising 5 GHz power is still fine
  assert.equal(validate({ ap_mac: AP, band: 'na', change: { tx_power_mode: 'high' } }, ctx()), null);
});

test('safety rules: Claude may not move 2.4 GHz without a lasting problem', () => {
  setupLive();
  history(7, 2);
  assert.match(validate({ ap_mac: AP, band: 'ng', change: { channel: 6 } }, ctx()), /only 2 of the last 7 days/);
  history(7, 4);
  assert.equal(validate({ ap_mac: AP, band: 'ng', change: { channel: 6 } }, ctx()), null);
});

test('verification can ignore link speed (used for 2.4 GHz smart devices)', () => {
  const before = { satisfaction: 90, retry_pct: 10, interference: 20, cu_total: 40, avg_rate: 52 };
  const after = { ...before, avg_rate: 37 }; // like proposal #1: only the speed dropped
  assert.equal(compare(before, after).verdict, 'worse');
  assert.equal(compare(before, after, { ignoreSpeed: true }).verdict, 'neutral');
});

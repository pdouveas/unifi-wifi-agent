// No ping-pong: don't return to a channel left recently, and leave a channel alone after a move that made no
// measurable difference. Smart-device mode is switched off here so its 14-day cooldown doesn't hide these rules.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-agent-pingpong-'));
process.env.ANTHROPIC_API_KEY = '';
process.env.DISCORD_BOT_TOKEN = '';

const { db, now } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { live } = await import('../src/collector.js');
const { runRules } = await import('../src/analyzer/rules.js');
const { validate, channelHistory } = await import('../src/analyzer/index.js');

const AP = 'aa:bb:cc:00:00:01';
const available = { ng: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], na: [36, 40, 44, 48, 149, 153, 157, 161], na_dfs: [] };
const savedSmart = config.agent.smartDeviceMode2g;

/** Record a past change in the history, as the executor would have. */
function addChange({ band = 'ng', from, to, status, verdict = null, daysAgo }) {
  const t = now() - daysAgo * 86400_000;
  db.prepare(`INSERT INTO proposals (created_at, status, source, ap_mac, ap_name, band, change_json, previous_json,
      title, applied_at, result_json) VALUES (?, ?, 'ai', ?, 'AP', ?, ?, ?, 'test', ?, ?)`)
    .run(t, status, AP, band, JSON.stringify(to), JSON.stringify(from), t, verdict ? JSON.stringify({ verdict }) : null);
}

function setRadios(ng, na) {
  live.aps = [{ mac: AP, name: 'AP', state: 1, radios: [
    { band: 'ng', channel: ng, width: 20, tx_power_mode: 'high' },
    { band: 'na', channel: na, width: 80, tx_power_mode: 'high' },
  ] }];
  live.channels = available;
}
const ctx = () => ({ plan: new Map() });

beforeEach(() => {
  db.exec('DELETE FROM proposals');
  config.agent.smartDeviceMode2g = false;
});
after(() => { config.agent.smartDeviceMode2g = savedSmart; });

test('your real week: after 1→11 (rolled back) and 1→6 (no change), going back 6→1 is blocked', () => {
  addChange({ from: { channel: 1 }, to: { channel: 11 }, status: 'rolled_back', verdict: 'worse', daysAgo: 8 });
  addChange({ from: { channel: 1 }, to: { channel: 6 }, status: 'kept', verdict: 'neutral', daysAgo: 5 });
  setRadios(6, 149);
  assert.match(validate({ ap_mac: AP, band: 'ng', change: { channel: 1 } }, ctx()), /left channel 1/);
});

test('a rolled-back move does not count as leaving a channel', () => {
  addChange({ from: { channel: 1 }, to: { channel: 11 }, status: 'rolled_back', verdict: 'worse', daysAgo: 5 });
  assert.equal(channelHistory(AP, 'ng').left.size, 0);
});

test('after a move with no measurable effect, the channel is left alone but width changes are still allowed', () => {
  addChange({ band: 'na', from: { channel: 36 }, to: { channel: 149 }, status: 'kept', verdict: 'neutral', daysAgo: 3 });
  setRadios(1, 149);
  assert.match(validate({ ap_mac: AP, band: 'na', change: { channel: 44 } }, ctx()), /no measurable difference/);
  assert.match(validate({ ap_mac: AP, band: 'na', change: { channel: 36 } }, ctx()), /left channel 36/);
  assert.equal(validate({ ap_mac: AP, band: 'na', change: { width: 40 } }, ctx()), null);
});

test('after the settle period the radio may move freely again', () => {
  addChange({ from: { channel: 1 }, to: { channel: 6 }, status: 'kept', verdict: 'neutral', daysAgo: config.agent.settleDays + 1 });
  setRadios(6, 149);
  assert.equal(validate({ ap_mac: AP, band: 'ng', change: { channel: 1 } }, ctx()), null);
});

const congested24 = (extra) => ({
  ap_mac: AP, ap_name: 'AP', band: 'ng', channel: 6, width: 20, tx_power_mode: 'high', locked: false,
  stats: { cu_total: 60, interference: 40, num_sta: 8, retry_pct: 30, busy_samples: 500, bad_days: 7 },
  ...extra,
});
const neighbours = [
  { band: 'ng', channel: 6, width: 20, signal: -45, essid: 'A' },
  { band: 'ng', channel: 11, width: 20, signal: -75, essid: 'B' },
]; // channel 1 is cleanest, then 11

test('rule engine never picks a recently left channel, and never moves a settled radio', () => {
  const free = runRules({ radios: [congested24({})], neighbors: neighbours, available, apCount: 1 });
  assert.equal(free.candidates[0].change.channel, 1);
  const avoid = runRules({ radios: [congested24({ avoid_channels: [1] })], neighbors: neighbours, available, apCount: 1 });
  assert.equal(avoid.candidates[0]?.change.channel, 11);
  const settled = runRules({ radios: [congested24({ channel_settled: true })], neighbors: neighbours, available, apCount: 1 });
  assert.equal(settled.candidates.length, 0);
});

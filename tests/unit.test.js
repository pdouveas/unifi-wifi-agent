// Unit tests: channel maths, rule engine, keep/rollback verdicts, text cleaning, host checks, error messages.
// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep test data out of the project, and make sure no real services are configured
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-agent-unit-'));
process.env.ANTHROPIC_API_KEY = '';
process.env.DISCORD_BOT_TOKEN = '';

const { spanFor, overlaps, bondGroup, supportsWidth, candidateChannels } = await import('../src/analyzer/channels.js');
const { runRules } = await import('../src/analyzer/rules.js');
const configModule = await import('../src/config.js');
const { compare } = await import('../src/executor.js');
const { cleanSsid, cleanText } = await import('../src/sanitize.js');
const { hostAllowed } = await import('../src/security.js');
const { explainNetworkError } = await import('../src/unifi.js');

test('2.4 GHz: channels 1, 6 and 11 do not overlap, neighbours do', () => {
  assert.equal(overlaps(spanFor('ng', 1, 20), spanFor('ng', 6, 20)), false);
  assert.equal(overlaps(spanFor('ng', 6, 20), spanFor('ng', 11, 20)), false);
  assert.equal(overlaps(spanFor('ng', 1, 20), spanFor('ng', 3, 20)), true);
});

test('5 GHz: channel bonding groups and overlap', () => {
  assert.deepEqual(bondGroup(44, 80), [36, 48]);
  assert.deepEqual(bondGroup(153, 40), [149, 153]);
  assert.equal(overlaps(spanFor('na', 36, 80), spanFor('na', 44, 20)), true);
  assert.equal(overlaps(spanFor('na', 36, 80), spanFor('na', 149, 80)), false);
  assert.equal(supportsWidth(165, 40), false);
  assert.equal(supportsWidth(36, 80), true);
});

test('candidate channels respect the controller list and DFS setting', () => {
  const available = { ng: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], na: [36, 40, 44, 48, 149, 153, 157, 161, 165], na_dfs: [52, 56, 60, 64] };
  assert.deepEqual(candidateChannels('ng', available, { allowDfs: false, width: 20 }), [1, 6, 11]);
  assert.deepEqual(candidateChannels('na', available, { allowDfs: false, width: 80 }), [36, 149]);
  assert.ok(!candidateChannels('na', available, { allowDfs: false, width: 20 }).includes(52));
  assert.ok(candidateChannels('na', available, { allowDfs: true, width: 20 }).includes(52));
});

const available = { ng: [1, 6, 11], na: [36, 40, 44, 48, 149, 153, 157, 161], na_dfs: [] };
const busyRadio = (over = {}) => ({
  ap_mac: 'aa:aa:aa:aa:aa:01', ap_name: 'AP 1', band: 'na', channel: 36, width: 80, tx_power_mode: 'high', locked: false,
  stats: { cu_total: 80, interference: 60, num_sta: 5, retry_pct: 12, avg_rssi: -60, busy_samples: 100 },
  ...over,
});

test('rule engine moves a congested radio away from a strong neighbour', () => {
  const { candidates } = runRules({
    radios: [busyRadio()],
    neighbors: [{ band: 'na', channel: 36, width: 80, signal: -55, essid: 'Neighbour' }],
    available,
    apCount: 1,
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].change.channel, 149);
});

test('rule engine leaves a locked radio alone', () => {
  const { candidates } = runRules({
    radios: [busyRadio({ locked: true })],
    neighbors: [{ band: 'na', channel: 36, width: 80, signal: -55, essid: 'Neighbour' }],
    available,
    apCount: 1,
  });
  assert.equal(candidates.length, 0);
});

test('2.4 GHz power with several APs: lowered normally, never in smart-device mode', () => {
  const radio = busyRadio({ band: 'ng', channel: 6, width: 20, stats: { cu_total: 20, interference: 5, num_sta: 2, retry_pct: 2, busy_samples: 50 } });
  const { config } = configModule;
  const saved = config.agent.smartDeviceMode2g;
  try {
    config.agent.smartDeviceMode2g = false;
    assert.equal(runRules({ radios: [radio], neighbors: [], available, apCount: 1 }).candidates.length, 0);
    assert.equal(runRules({ radios: [radio], neighbors: [], available, apCount: 2 }).candidates[0].change.tx_power_mode, 'medium');
    config.agent.smartDeviceMode2g = true;
    assert.equal(runRules({ radios: [radio], neighbors: [], available, apCount: 2 }).candidates.length, 0);
  } finally {
    config.agent.smartDeviceMode2g = saved;
  }
});

test('verification verdicts: worse, better, neutral', () => {
  const base = { satisfaction: 85, retry_pct: 6, interference: 20, cu_total: 40, avg_rate: 500, avg_rssi: -60 };
  assert.equal(compare(base, { ...base, satisfaction: 79 }).verdict, 'worse');
  assert.equal(compare(base, { ...base, retry_pct: 12 }).verdict, 'worse');
  assert.equal(compare(base, { ...base, avg_rate: 350 }).verdict, 'worse');
  assert.equal(compare(base, { ...base, interference: 10 }).verdict, 'better');
  assert.equal(compare(base, { ...base, satisfaction: 84 }).verdict, 'neutral');
});

test('untrusted text is cleaned', () => {
  assert.equal(cleanSsid('Bad\u0000Name‮'), 'BadName');
  assert.equal(cleanSsid('x'.repeat(50)).length, 32);
  assert.equal(cleanSsid(''), '(hidden)');
  const t = cleanText('see https://evil.example/x @everyone <@123456789012345678>');
  assert.ok(!t.includes('https://'));
  assert.ok(!t.includes('@everyone'));
  assert.ok(!t.includes('<@'));
});

test('host check allows LAN addresses and blocks foreign domains', () => {
  for (const h of ['192.168.1.2:8088', 'localhost:8088', 'diskstation:8088', 'nas.local:8088', '[::1]:8088']) {
    assert.equal(hostAllowed(h), true, h);
  }
  for (const h of ['attacker.example.com', 'evil.com:8088', '']) assert.equal(hostAllowed(h), false, h);
});

test('network errors are explained in plain words', () => {
  const mk = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code }) });
  assert.match(explainNetworkError(mk('ECONNREFUSED'), 'https://192.168.1.2:8443'), /refused/);
  assert.match(explainNetworkError(mk('UND_ERR_CONNECT_TIMEOUT'), 'https://192.168.1.2:8443'), /No answer/);
});

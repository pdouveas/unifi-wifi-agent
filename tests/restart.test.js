// Regression tests for what a restarting controller sends (seen on a real controller restart, Nov 29):
//  - an empty answer instead of a list  → "Cannot read properties of null (reading 'filter')"
//  - devices reported without uptime/version/power yet → "Provided value cannot be bound to SQLite parameter 8"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-agent-restart-'));
process.env.ANTHROPIC_API_KEY = '';
process.env.DISCORD_BOT_TOKEN = '';

const { UnifiClient } = await import('../src/unifi.js');
const { collectOnce, live } = await import('../src/collector.js');

test('an empty answer from a starting controller gives a clear error', async () => {
  const client = new UnifiClient({ url: 'https://192.0.2.1:8443', username: 'u', password: 'p', site: 'default', verifyTls: false });
  client.request = async () => null; // what the controller effectively returned while starting up
  await assert.rejects(() => client.getAccessPoints(), /no data/i);
  await assert.rejects(() => client.getClients(), /no data/i);
  await assert.rejects(() => client.getNeighbors(), /no data/i);
});

test('an AP reported with missing fields is stored without errors', async () => {
  const fakeController = {
    getAccessPoints: async () => [{
      mac: 'aa:bb:cc:00:00:01', id: 'x', name: 'AP', state: 1, num_sta: 0,
      model: undefined, ip: undefined, version: undefined, uptime: undefined,
      radios: [{ band: 'na', channel: 36, width: 80, tx_power_mode: 'high', tx_power: undefined,
        cu_total: 5, cu_self: 1, num_sta: 0, satisfaction: undefined }],
    }],
    getClients: async () => [],
    getNeighbors: async () => [],
    getAvailableChannels: async () => null,
  };
  await collectOnce(fakeController);
  assert.equal(live.error, null, `collector reported: ${live.error}`);
  assert.equal(live.aps.length, 1);
});

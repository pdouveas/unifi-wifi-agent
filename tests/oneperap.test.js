// One change per AP at a time: while a change on an AP is being applied or measured, other changes on that AP wait.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-agent-oneperap-'));
process.env.ANTHROPIC_API_KEY = '';
process.env.DISCORD_BOT_TOKEN = '';

const { db, now, getProposal, updateProposal } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { executorTick, decide } = await import('../src/executor.js');

const AP1 = 'aa:bb:cc:00:00:01';
const AP2 = 'aa:bb:cc:00:00:02';
const saved = { ...config.agent };

// A pretend controller that records which changes were sent to it
const applied = [];
const fakeController = {
  applyRadioChange: async (apMac, band, change) => { applied.push(`${apMac}|${band}`); return { channel: 1, width: 20, tx_power_mode: 'high' }; },
  getAccessPoints: async () => [], getClients: async () => [], getNeighbors: async () => [], getAvailableChannels: async () => null,
};

function approved(apMac, band, change) {
  const r = db.prepare(`INSERT INTO proposals (created_at, status, source, ap_mac, ap_name, band, change_json, previous_json,
      title, decided_by, decided_at, apply_now) VALUES (?, 'approved', 'ai', ?, ?, ?, ?, '{}', 'test', 'test', ?, 0)`)
    .run(now(), apMac, apMac === AP1 ? 'U6+' : 'Other AP', band, JSON.stringify(change), now());
  return Number(r.lastInsertRowid);
}

before(() => {
  config.agent.maintenanceWindow = '00:00-23:59'; // "now" is always inside the window for this test
  config.agent.maxChangesPerWindow = 5;
  config.agent.autonomy = 'approve';
});
after(() => Object.assign(config.agent, saved));

test('Nov 28 replayed: two changes on the same AP are applied one after the other, other APs are not held up', async () => {
  const first = approved(AP1, 'ng', { channel: 11 }); // like #1
  const second = approved(AP1, 'na', { width: 80 }); // like #2, same AP
  const other = approved(AP2, 'na', { channel: 149 }); // a different AP

  await executorTick(fakeController);
  assert.deepEqual(applied, [`${AP1}|ng`, `${AP2}|na`]);
  assert.equal(getProposal(first).status, 'verifying');
  assert.equal(getProposal(second).status, 'approved', 'must wait while #first is measured');
  assert.equal(getProposal(other).status, 'verifying');

  // "Apply now" on the waiting change is refused with an explanation
  await assert.rejects(() => decide(fakeController, second, 'apply_now', 'test'), /still being measured/);

  // Once the first change's measurement is finished, the waiting change goes ahead
  updateProposal(first, { status: 'kept', verified_at: now() });
  await executorTick(fakeController);
  assert.equal(getProposal(second).status, 'verifying');
  assert.deepEqual(applied.slice(-1), [`${AP1}|na`]);
});

test('the reason for waiting is logged once, not on every tick', async () => {
  db.exec('DELETE FROM proposals');
  approved(AP1, 'ng', { channel: 6 });
  const waiting = approved(AP1, 'na', { width: 40 });
  await executorTick(fakeController);
  await executorTick(fakeController);
  await executorTick(fakeController);
  const notes = db.prepare("SELECT COUNT(*) AS n FROM events WHERE message LIKE ?").get(`#${waiting} waits:%`).n;
  assert.equal(notes, 1);
});

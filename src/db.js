// SQLite storage using Node's built-in node:sqlite (no native build needed on the NAS).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new DatabaseSync(path.join(config.dataDir, 'agent.db'));

db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS radio_samples (
  ts            INTEGER NOT NULL,
  ap_mac        TEXT NOT NULL,
  ap_name       TEXT,
  band          TEXT NOT NULL,      -- ng = 2.4 GHz, na = 5 GHz, 6e = 6 GHz
  channel       INTEGER,
  width         INTEGER,
  tx_power_mode TEXT,
  tx_power      INTEGER,
  cu_total      REAL,               -- channel busy %, all sources
  cu_self       REAL,               -- channel busy % caused by this AP
  interference  REAL,               -- cu_total - cu_self
  num_sta       INTEGER,
  satisfaction  REAL,
  retry_pct     REAL,
  avg_rssi      REAL,               -- avg client signal (dBm)
  avg_rate      REAL                -- avg client link rate (Mbps)
);
CREATE INDEX IF NOT EXISTS idx_rs ON radio_samples(ap_mac, band, ts);
CREATE INDEX IF NOT EXISTS idx_rs_ts ON radio_samples(ts);

CREATE TABLE IF NOT EXISTS neighbors (
  bssid   TEXT PRIMARY KEY,
  essid   TEXT,
  band    TEXT,
  channel INTEGER,
  width   INTEGER,
  signal  INTEGER,                  -- dBm
  seen_by TEXT,
  last_seen INTEGER
);

CREATE TABLE IF NOT EXISTS aps (
  mac       TEXT PRIMARY KEY,
  id        TEXT,
  name      TEXT,
  model     TEXT,
  ip        TEXT,
  state     INTEGER,
  version   TEXT,
  uptime    INTEGER,
  num_sta   INTEGER,
  radios    TEXT,                   -- JSON: current radio config
  last_seen INTEGER
);

CREATE TABLE IF NOT EXISTS proposals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    INTEGER NOT NULL,
  status        TEXT NOT NULL,      -- pending approved rejected expired applying verifying kept rolled_back failed superseded
  source        TEXT,               -- rules | ai
  ap_mac        TEXT NOT NULL,
  ap_name       TEXT,
  band          TEXT NOT NULL,
  change_json   TEXT NOT NULL,      -- {channel, width, tx_power_mode}
  previous_json TEXT,
  title         TEXT,
  reason        TEXT,
  expected      TEXT,
  confidence    TEXT,
  baseline_json TEXT,
  result_json   TEXT,
  decided_by    TEXT,
  decided_at    INTEGER,
  apply_now     INTEGER DEFAULT 0,
  applied_at    INTEGER,
  verified_at   INTEGER,
  discord_msg   TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  ts    INTEGER NOT NULL,
  level TEXT NOT NULL,              -- info | warn | error | change
  message TEXT NOT NULL,
  data  TEXT
);

CREATE TABLE IF NOT EXISTS analyses (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER NOT NULL,
  source  TEXT,
  summary TEXT,
  raw     TEXT
);

CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
`);

export const now = () => Date.now();

export function logEvent(level, message, data) {
  db.prepare('INSERT INTO events (ts, level, message, data) VALUES (?, ?, ?, ?)')
    .run(now(), level, message, data ? JSON.stringify(data) : null);
  const tag = { info: 'INFO', warn: 'WARN', error: 'ERROR', change: 'CHANGE' }[level] || level;
  console.log(`[${new Date().toISOString()}] ${tag} ${message}`);
}

export function kvGet(k, def = null) {
  const row = db.prepare('SELECT v FROM kv WHERE k = ?').get(k);
  return row ? JSON.parse(row.v) : def;
}
export function kvSet(k, v) {
  db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));
}

export function getProposal(id) {
  return hydrate(db.prepare('SELECT * FROM proposals WHERE id = ?').get(id));
}
export function hydrate(p) {
  if (!p) return p;
  return {
    ...p,
    change: JSON.parse(p.change_json || '{}'),
    previous: p.previous_json ? JSON.parse(p.previous_json) : null,
    baseline: p.baseline_json ? JSON.parse(p.baseline_json) : null,
    result: p.result_json ? JSON.parse(p.result_json) : null,
  };
}
export function updateProposal(id, fields) {
  const cols = Object.keys(fields);
  if (!cols.length) return;
  const sql = `UPDATE proposals SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...cols.map((c) => fields[c]), id);
}

export function pruneOldData() {
  const cutoff = now() - config.agent.retentionDays * 86400_000;
  db.prepare('DELETE FROM radio_samples WHERE ts < ?').run(cutoff);
  db.prepare('DELETE FROM events WHERE ts < ?').run(now() - 90 * 86400_000);
  db.prepare('DELETE FROM neighbors WHERE last_seen < ?').run(now() - 7 * 86400_000);
}

// Polls the controller and stores per-radio metrics.
import { db, now, logEvent, kvSet } from './db.js';
import { config } from './config.js';
import { notify } from './notify/index.js';
import { cleanSsid } from './sanitize.js';
import { isCongested, MIN_SAMPLES_PER_DAY } from './analyzer/thresholds.js';

const prevCounters = new Map(); // ap_mac+band -> {tx_packets, tx_retries}
const lastState = new Map(); // ap_mac -> state
let lastNeighborScan = 0;
export const live = { aps: [], clients: [], updatedAt: null, error: null, channels: null };

const insertSample = db.prepare(`INSERT INTO radio_samples
  (ts, ap_mac, ap_name, band, channel, width, tx_power_mode, tx_power, cu_total, cu_self, interference,
   num_sta, satisfaction, retry_pct, avg_rssi, avg_rate)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

const upsertAp = db.prepare(`INSERT INTO aps (mac, id, name, model, ip, state, version, uptime, num_sta, radios, last_seen)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(mac) DO UPDATE SET id=excluded.id, name=excluded.name, model=excluded.model, ip=excluded.ip,
   state=excluded.state, version=excluded.version, uptime=excluded.uptime, num_sta=excluded.num_sta,
   radios=excluded.radios, last_seen=excluded.last_seen`);

const upsertNeighbor = db.prepare(`INSERT INTO neighbors (bssid, essid, band, channel, width, signal, seen_by, last_seen)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(bssid) DO UPDATE SET essid=excluded.essid, band=excluded.band, channel=excluded.channel,
   width=excluded.width, signal=excluded.signal, seen_by=excluded.seen_by, last_seen=excluded.last_seen`);

// SQLite accepts null ("no value") but refuses undefined, which is what a field the controller didn't send becomes.
const sql = (...values) => values.map((v) => (v === undefined ? null : v));

export async function collectOnce(unifi) {
  const ts = now();
  try {
    const [aps, clients] = await Promise.all([unifi.getAccessPoints(), unifi.getClients()]);
    if (!live.channels) live.channels = await unifi.getAvailableChannels();

    db.exec('BEGIN');
    for (const ap of aps) {
      upsertAp.run(...sql(ap.mac, ap.id, ap.name, ap.model, ap.ip, ap.state, ap.version, ap.uptime, ap.num_sta,
        JSON.stringify(ap.radios.map(({ tx_packets, tx_retries, ...r }) => r)), ts));

      for (const r of ap.radios) {
        const key = ap.mac + r.band;
        const prev = prevCounters.get(key);
        let retryPct = null;
        if (prev && r.tx_packets != null && r.tx_retries != null) {
          const dp = r.tx_packets - prev.tx_packets;
          const dr = r.tx_retries - prev.tx_retries;
          if (dp > 50 && dr >= 0) retryPct = Math.min(100, (dr / (dp + dr)) * 100);
        }
        if (r.tx_packets != null) prevCounters.set(key, { tx_packets: r.tx_packets, tx_retries: r.tx_retries });

        const cl = clients.filter((c) => c.ap_mac === ap.mac && c.band === r.band);
        const avg = (arr) => (arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null);
        const avgRssi = avg(cl.map((c) => c.signal).filter((x) => x != null));
        const avgRate = avg(cl.map((c) => c.tx_rate).filter((x) => x != null));
        const interference = r.cu_total != null && r.cu_self != null ? Math.max(0, r.cu_total - r.cu_self) : null;

        if (ap.state === 1) {
          insertSample.run(...sql(ts, ap.mac, ap.name, r.band, r.channel, r.width, r.tx_power_mode, r.tx_power,
            r.cu_total, r.cu_self, interference, cl.length || r.num_sta, r.satisfaction, retryPct, avgRssi, avgRate));
        }
      }

      const was = lastState.get(ap.mac);
      if (was === 1 && ap.state !== 1) {
        logEvent('warn', `${ap.name} went offline`);
        notify.alert(`⚠️ **${ap.name}** went offline`);
      } else if (was !== undefined && was !== 1 && ap.state === 1) {
        logEvent('info', `${ap.name} is back online`);
        notify.alert(`✅ **${ap.name}** is back online`);
      }
      lastState.set(ap.mac, ap.state);
    }
    db.exec('COMMIT');

    if (ts - lastNeighborScan > 10 * 60_000) {
      lastNeighborScan = ts;
      const neighbors = await unifi.getNeighbors();
      // UniFi BSSIDs are the AP MAC with the first and last octet tweaked: compare the middle octets
      const ownMacs = new Set(aps.map((a) => a.mac.slice(3, 14)));
      db.exec('BEGIN');
      for (const n of neighbors) {
        if (ownMacs.has(n.bssid?.slice(3, 14))) continue;
        upsertNeighbor.run(String(n.bssid).slice(0, 17), cleanSsid(n.essid), String(n.band).slice(0, 3),
          Number(n.channel) || null, Number(n.width) || 20, Number(n.signal) || -90, String(n.seen_by ?? '').slice(0, 17), ts);
      }
      db.exec('COMMIT');
    }

    live.aps = aps;
    live.clients = clients;
    live.updatedAt = ts;
    if (live.error) logEvent('info', 'Controller connection restored');
    live.error = null;
    live.errorReason = null;
    kvSet('last_collect', ts);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    // log (and alert) when the reason changes, not on every failed poll
    const reason = err.message.replace(/ (next login attempt in d+ min)$/, '');
    if (reason !== live.errorReason) {
      logEvent('error', `Cannot read the UniFi controller: ${reason}`);
      notify.alert(`❌ Cannot read the UniFi controller: ${reason}`);
    }
    live.errorReason = reason;
    live.error = err.message;
  }
}

export function startCollector(unifi) {
  collectOnce(unifi);
  return setInterval(() => collectOnce(unifi), config.agent.pollSeconds * 1000);
}

/** Averages for one radio over the last `hours`, only counting samples that had clients for quality metrics. */
export function radioStats(apMac, band, sinceTs, untilTs = now()) {
  return db.prepare(`SELECT
      COUNT(*) AS samples,
      AVG(cu_total) AS cu_total, MAX(cu_total) AS cu_total_max,
      AVG(interference) AS interference,
      AVG(num_sta) AS num_sta, MAX(num_sta) AS num_sta_max,
      AVG(CASE WHEN num_sta > 0 THEN satisfaction END) AS satisfaction,
      AVG(CASE WHEN num_sta > 0 THEN retry_pct END) AS retry_pct,
      AVG(CASE WHEN num_sta > 0 THEN avg_rssi END) AS avg_rssi,
      AVG(CASE WHEN num_sta > 0 THEN avg_rate END) AS avg_rate,
      SUM(CASE WHEN num_sta > 0 THEN 1 ELSE 0 END) AS busy_samples
    FROM radio_samples WHERE ap_mac = ? AND band = ? AND ts >= ? AND ts < ?`).get(apMac, band, sinceTs, untilTs);
}

/**
 * How many of the last `days` 24-hour periods were congested for this radio.
 * Returns { bad, judged }: judged = periods with enough data to decide.
 */
export function badDays(apMac, band, days = 7, untilTs = now()) {
  const start = untilTs - days * 86400_000;
  const rows = db.prepare(`SELECT
      CAST((ts - ?) / 86400000 AS INTEGER) AS day, -- whole days: the driver passes numbers as decimals
      COUNT(*) AS samples,
      AVG(interference) AS interference,
      AVG(cu_total) AS cu_total,
      AVG(CASE WHEN num_sta > 0 THEN retry_pct END) AS retry_pct
    FROM radio_samples WHERE ap_mac = ? AND band = ? AND ts >= ? AND ts < ?
    GROUP BY day`).all(start, apMac, band, start, untilTs);
  const judged = rows.filter((r) => r.samples >= MIN_SAMPLES_PER_DAY);
  return { bad: judged.filter(isCongested).length, judged: judged.length };
}

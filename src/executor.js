// Applies approved proposals, verifies the outcome, and rolls back changes that made things worse.
import { db, now, logEvent, getProposal, updateProposal, hydrate } from './db.js';
import { config } from './config.js';
import { radioStats, collectOnce } from './collector.js';
import { notify } from './notify/index.js';

const SETTLE_MS = 10 * 60_000; // ignore the first 10 minutes after a change (clients reconnecting)
const MIN_BUSY_SAMPLES = 20;
const MAX_VERIFY_MS = 48 * 3600_000;
let busy = false;

function parseWindow(spec) {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(spec.trim());
  if (!m) return { start: 180, end: 300 };
  return { start: +m[1] * 60 + +m[2], end: +m[3] * 60 + +m[4] };
}

export function inMaintenanceWindow(date = new Date()) {
  const { start, end } = parseWindow(config.agent.maintenanceWindow);
  const mins = date.getHours() * 60 + date.getMinutes();
  return start <= end ? mins >= start && mins < end : mins >= start || mins < end;
}

export function nextWindowStart(date = new Date()) {
  const { start } = parseWindow(config.agent.maintenanceWindow);
  const d = new Date(date);
  d.setSeconds(0, 0);
  d.setHours(Math.floor(start / 60), start % 60);
  if (d <= date) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function appliedInCurrentWindow() {
  const { start, end } = parseWindow(config.agent.maintenanceWindow);
  const len = ((end - start + 1440) % 1440 || 1440) * 60_000;
  return db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE applied_at > ? AND decided_by IS NOT NULL AND apply_now = 0")
    .get(now() - len).n;
}

async function apply(unifi, p) {
  updateProposal(p.id, { status: 'applying' });
  const appliedAt = now();
  const baseline = radioStats(p.ap_mac, p.band, appliedAt - config.agent.lookbackHours * 3600_000, appliedAt);
  try {
    const previousRaw = await unifi.applyRadioChange(p.ap_mac, p.band, p.change);
    updateProposal(p.id, {
      status: 'verifying',
      applied_at: appliedAt,
      baseline_json: JSON.stringify(baseline),
      // keep the controller's own previous values (e.g. channel "auto") for an exact rollback
      previous_json: JSON.stringify({ ...p.previous, raw: previousRaw }),
    });
    logEvent('change', `Applied #${p.id}: ${p.title}`);
    collectOnce(unifi);
    const fresh = getProposal(p.id);
    notify.proposalUpdated(fresh);
    notify.alert(`🔧 Applied **#${p.id}** ${p.title}. Checking results in ~${config.agent.verifyHours}h.`);
  } catch (err) {
    updateProposal(p.id, { status: 'failed', result_json: JSON.stringify({ error: err.message }) });
    logEvent('error', `Failed to apply #${p.id}: ${err.message}`);
    notify.proposalUpdated(getProposal(p.id));
    notify.alert(`❌ Could not apply **#${p.id}** ${p.title}: ${err.message}`);
  }
}

export async function rollback(unifi, p, why) {
  const prev = p.previous?.raw || p.previous;
  const change = { channel: prev.channel, width: prev.width, tx_power_mode: prev.tx_power_mode };
  try {
    await unifi.applyRadioChange(p.ap_mac, p.band, change);
    updateProposal(p.id, { status: 'rolled_back', verified_at: now(),
      result_json: JSON.stringify({ ...(p.result || {}), verdict: 'worse', rollback_reason: why }) });
    logEvent('change', `Rolled back #${p.id}: ${why}`);
    collectOnce(unifi);
    notify.proposalUpdated(getProposal(p.id));
    notify.alert(`↩️ Rolled back **#${p.id}** ${p.title}\n${why}`);
  } catch (err) {
    logEvent('error', `Rollback of #${p.id} failed: ${err.message}`);
    notify.alert(`❌ Rollback of **#${p.id}** failed: ${err.message} — please check the controller.`);
  }
}

// What counts as a real change in each metric. Negative = a drop, positive = a rise.
const METRICS = [
  { key: 'satisfaction', label: 'satisfaction', unit: '', worse: -5, better: +2 },
  { key: 'retry_pct', label: 'retries', unit: '%', worse: +5, better: -2 },
  { key: 'interference', label: 'interference', unit: '%', worse: +15, better: -8 },
  { key: 'avg_rate_pct', label: 'client speed', unit: ' Mbps', worse: -25, better: +10, speed: true, shown: 'avg_rate', digits: 0 },
];

function deltas(before, after) {
  const d = (k) => (before[k] != null && after[k] != null ? after[k] - before[k] : null);
  return {
    satisfaction: d('satisfaction'),
    retry_pct: d('retry_pct'),
    interference: d('interference'),
    cu_total: d('cu_total'),
    avg_rate_pct: before.avg_rate && after.avg_rate ? ((after.avg_rate - before.avg_rate) / before.avg_rate) * 100 : null,
    avg_rssi: d('avg_rssi'),
  };
}

/**
 * The network's natural day-to-day swing: how much each metric moved between two days when nothing was changed.
 * Returns null when the control day doesn't have enough data.
 */
export function naturalSwing(control, before) {
  if ((control?.busy_samples ?? 0) < MIN_BUSY_SAMPLES || (before?.busy_samples ?? 0) < MIN_BUSY_SAMPLES) return null;
  const d = deltas(control, before);
  return Object.fromEntries(METRICS.map((m) => [m.key, d[m.key] == null ? null : Math.abs(d[m.key])]));
}

/**
 * Compare a radio before and after a change.
 * options.ignoreSpeed: don't judge by link speed (smart-home devices on 2.4 GHz don't need speed).
 * options.noise: the natural day-to-day swing (from naturalSwing). An effect only counts as "better" if it is bigger
 *   than that swing, and as "worse" if it is bigger than half of it (undoing is safer than claiming success).
 *   Effects inside the swing make the verdict "inconclusive".
 */
export function compare(before, after, { ignoreSpeed = false, noise = null } = {}) {
  const delta = deltas(before, after);
  const worse = [];
  const better = [];
  const unclear = [];
  for (const m of METRICS) {
    const d = delta[m.key];
    if (d == null || (m.speed && ignoreSpeed)) continue;
    const n = noise?.[m.key] ?? null;
    const shown = m.shown || m.key;
    const text = `${m.label} ${fmt(before[shown], m.digits)}${m.unit} → ${fmt(after[shown], m.digits)}${m.unit}` +
      (n != null ? ` (normal day-to-day swing ±${fmt(n, m.digits)}${m.speed ? '%' : m.unit})` : '');
    const crosses = (limit) => Math.sign(limit) * d >= Math.abs(limit);
    if (crosses(m.worse)) (n == null || Math.abs(d) > n * 0.5 ? worse : unclear).push(text);
    else if (crosses(m.better)) (n == null || Math.abs(d) > n ? better : unclear).push(text);
  }
  const verdict = worse.length ? 'worse' : better.length ? 'better' : unclear.length ? 'inconclusive' : 'neutral';
  return { verdict, worse, better, unclear, delta, noise };
}
const fmt = (v, d = 1) => (v == null ? '?' : Math.round(v * 10 ** d) / 10 ** d);

async function verify(unifi, p) {
  const start = p.applied_at + SETTLE_MS;
  const elapsed = now() - start;
  // Three windows of equal length (a full day with the default VERIFY_HOURS=24):
  //   control = two periods before the change, before = the period just before it, after = since the change
  const len = now() - start;
  const after = radioStats(p.ap_mac, p.band, start, now());
  let before = radioStats(p.ap_mac, p.band, start - len, start);
  const control = radioStats(p.ap_mac, p.band, start - 2 * len, start - len);
  const noise = naturalSwing(control, before);
  if ((before.busy_samples ?? 0) < MIN_BUSY_SAMPLES) before = p.baseline || before;

  if ((after.busy_samples ?? 0) < MIN_BUSY_SAMPLES || (before.busy_samples ?? 0) < MIN_BUSY_SAMPLES) {
    if (elapsed < MAX_VERIFY_MS) return; // wait for more data
    updateProposal(p.id, { status: 'kept', verified_at: now(), result_json: JSON.stringify({ verdict: 'unknown', note: 'not enough client activity to judge' }) });
    notify.proposalUpdated(getProposal(p.id));
    return;
  }
  const result = compare(before, after, { ignoreSpeed: p.band === 'ng' && config.agent.smartDeviceMode2g, noise });
  result.before = before;
  result.after = after;
  if (result.verdict === 'worse') {
    updateProposal(p.id, { result_json: JSON.stringify(result) });
    await rollback(unifi, getProposal(p.id), `Got worse: ${result.worse.join(', ')}`);
    return;
  }
  updateProposal(p.id, { status: 'kept', verified_at: now(), result_json: JSON.stringify(result) });
  logEvent('change', `Verified #${p.id}: ${result.verdict}`, result);
  notify.proposalUpdated(getProposal(p.id));
  notify.alert({
    better: `✅ **#${p.id}** ${p.title} improved things: ${result.better.join(', ')}`,
    inconclusive: `❔ **#${p.id}** ${p.title}: inconclusive. The changes (${result.unclear.join(', ')}) are within ` +
      'the network\'s normal day-to-day swing. Keeping it, and leaving this channel alone for a while.',
  }[result.verdict] || `➖ **#${p.id}** ${p.title}: no measurable difference, keeping it.`);
}

/**
 * One change per AP at a time: another change on this AP that is being applied or measured, or null.
 * (Measuring two changes on the same AP at once mixes up their results.)
 */
export function apBusyWith(apMac, exceptId = -1) {
  return db.prepare(`SELECT id, ap_name, title, applied_at FROM proposals
     WHERE ap_mac = ? AND id != ? AND status IN ('applying', 'verifying') ORDER BY id LIMIT 1`).get(apMac, exceptId) || null;
}

const waitingNoted = new Set(); // proposals whose "waiting" reason was already logged

/** Apply p unless its AP is busy; returns true if applied. */
async function applyIfApFree(unifi, p) {
  const other = apBusyWith(p.ap_mac, p.id);
  if (other) {
    if (!waitingNoted.has(p.id)) {
      waitingNoted.add(p.id);
      logEvent('info', `#${p.id} waits: change #${other.id} on ${other.ap_name} is still being measured (one change per AP at a time)`);
    }
    return false;
  }
  waitingNoted.delete(p.id);
  await apply(unifi, p);
  return true;
}

export async function executorTick(unifi) {
  if (busy) return;
  busy = true;
  try {
    if (config.agent.autonomy !== 'monitor') {
      // "Apply now" requests go immediately (decide() already refuses them for a busy AP)
      const urgent = db.prepare("SELECT * FROM proposals WHERE status = 'approved' AND apply_now = 1 ORDER BY id").all().map(hydrate);
      for (const p of urgent) await applyIfApFree(unifi, p);

      if (inMaintenanceWindow()) {
        let budget = config.agent.maxChangesPerWindow - appliedInCurrentWindow();
        const queue = db.prepare("SELECT * FROM proposals WHERE status = 'approved' ORDER BY id").all().map(hydrate);
        for (const p of queue) {
          if (budget <= 0) break;
          if (await applyIfApFree(unifi, p)) budget--;
        }
      }
    }
    const verifying = db.prepare("SELECT * FROM proposals WHERE status = 'verifying' AND applied_at < ?")
      .all(now() - config.agent.verifyHours * 3600_000).map(hydrate);
    for (const p of verifying) await verify(unifi, p);
  } catch (err) {
    logEvent('error', `Executor error: ${err.message}`);
  } finally {
    busy = false;
  }
}

/** User decisions from Discord or the dashboard. action: approve | reject | apply_now | rollback */
export async function decide(unifi, id, action, who) {
  const p = getProposal(id);
  if (!p) throw new Error(`Proposal #${id} not found`);
  if (action === 'rollback') {
    if (!['verifying', 'kept'].includes(p.status)) throw new Error(`#${id} is ${p.status}, nothing to roll back`);
    await rollback(unifi, p, `Manual rollback by ${who}`);
    return getProposal(id);
  }
  if (!['pending', 'approved'].includes(p.status)) throw new Error(`#${id} is already ${p.status}`);
  if (config.agent.autonomy === 'monitor' && action !== 'reject') throw new Error('Agent is in monitor-only mode (AUTONOMY=monitor)');
  if (action === 'reject') {
    updateProposal(id, { status: 'rejected', decided_by: who, decided_at: now() });
    logEvent('info', `#${id} rejected by ${who}`);
  } else if (action === 'approve') {
    updateProposal(id, { status: 'approved', decided_by: who, decided_at: now() });
    logEvent('info', `#${id} approved by ${who} (applies in maintenance window ${config.agent.maintenanceWindow})`);
  } else if (action === 'apply_now') {
    const other = apBusyWith(p.ap_mac, id);
    if (other) {
      const until = new Date(other.applied_at + config.agent.verifyHours * 3600_000).toLocaleString();
      throw new Error(`Change #${other.id} on ${other.ap_name} is still being measured (until about ${until}). ` +
        'Use Approve instead: it will be applied in the first maintenance window after that.');
    }
    updateProposal(id, { status: 'approved', apply_now: 1, decided_by: who, decided_at: now() });
    logEvent('info', `#${id} approved by ${who} to apply now`);
    setTimeout(() => executorTick(unifi), 100);
  } else {
    throw new Error(`Unknown action ${action}`);
  }
  const fresh = getProposal(id);
  notify.proposalUpdated(fresh);
  return fresh;
}

export function startExecutor(unifi) {
  return setInterval(() => executorTick(unifi), 60_000);
}

// Orchestrates an analysis run: snapshot -> rules -> Claude -> guardrails -> proposals.
import { db, now, logEvent, hydrate, updateProposal, getProposal } from '../db.js';
import { config } from '../config.js';
import { live, radioStats, badDays } from '../collector.js';
import { runRules, describeChange, notSustained2g } from './rules.js';
import { aiEnabled, aiReview } from './ai.js';
import { candidateChannels, spanFor, overlaps, supportsWidth, BAND_LABEL } from './channels.js';
import { notify } from '../notify/index.js';

let running = false;

const round = (v, d = 1) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

/** Hours a radio must rest after a change: longer for 2.4 GHz in smart-device mode. */
export function cooldownHoursFor(band) {
  return band === 'ng' && config.agent.smartDeviceMode2g ? config.agent.cooldownHours2g : config.agent.cooldownHours;
}

const POWER_LEVEL = { low: 1, medium: 2, high: 3, auto: 3 };

function radioLock(apMac, band) {
  const hours = cooldownHoursFor(band);
  const cooldownSince = now() - hours * 3600_000;
  const recent = db.prepare(`SELECT id, status, applied_at FROM proposals WHERE ap_mac = ? AND band = ?
     AND (status IN ('approved','applying','verifying') OR (applied_at IS NOT NULL AND applied_at > ?))
     ORDER BY id DESC LIMIT 1`).get(apMac, band, cooldownSince);
  if (!recent) return null;
  if (['approved', 'applying', 'verifying'].includes(recent.status)) return `change #${recent.id} is ${recent.status}`;
  return `cooldown until ${new Date(recent.applied_at + hours * 3600_000).toISOString()}`;
}

/**
 * The radio's recent channel moves (last SETTLE_DAYS):
 *  left    – channels it moved away from (rolled-back moves don't count: the agent itself went back)
 *  settled – the latest channel move that made no measurable difference → leave the channel alone until `until`
 */
export function channelHistory(apMac, band) {
  const days = config.agent.settleDays;
  const rows = db.prepare(`SELECT id, status, change_json, previous_json, result_json, applied_at FROM proposals
     WHERE ap_mac = ? AND band = ? AND applied_at IS NOT NULL AND applied_at > ? ORDER BY applied_at`)
    .all(apMac, band, now() - days * 86400_000);
  const left = new Map(); // channel -> when it was left
  let settled = null;
  for (const r of rows) {
    const change = JSON.parse(r.change_json || '{}');
    if (change.channel == null) continue;
    const prev = JSON.parse(r.previous_json || '{}');
    if (r.status !== 'rolled_back' && Number(prev.channel)) left.set(Number(prev.channel), r.applied_at);
    const verdict = r.result_json ? JSON.parse(r.result_json).verdict : null;
    if (r.status === 'kept' && ['neutral', 'unknown', 'inconclusive'].includes(verdict)) {
      settled = { id: r.id, until: r.applied_at + days * 86400_000 };
    }
  }
  return { left, settled };
}

const day = (ts) => new Date(ts).toISOString().slice(0, 10);

function recentlyRefused(apMac, band, change) {
  const since = now() - 14 * 86400_000;
  const rows = db.prepare(`SELECT change_json FROM proposals WHERE ap_mac = ? AND band = ?
     AND status IN ('rejected','rolled_back') AND created_at > ?`).all(apMac, band, since);
  return rows.some((r) => {
    const c = JSON.parse(r.change_json);
    return ['channel', 'width', 'tx_power_mode'].every((k) => (c[k] ?? null) === (change[k] ?? null));
  });
}

export function buildSnapshot() {
  const since = now() - config.agent.lookbackHours * 3600_000;
  const radios = [];
  const aps = [];
  for (const ap of live.aps) {
    const apOut = { mac: ap.mac, name: ap.name, model: ap.model, online: ap.state === 1, radios: [] };
    for (const r of ap.radios) {
      const st = radioStats(ap.mac, r.band, since);
      const days = badDays(ap.mac, r.band, 7);
      const moves = channelHistory(ap.mac, r.band);
      const lock = radioLock(ap.mac, r.band);
      const excluded = config.agent.excludeRadios.includes(`${ap.mac}:${r.band}`.toLowerCase());
      const stats = {
        samples: st.samples,
        busy_samples: st.busy_samples,
        cu_total_avg: round(st.cu_total), cu_total_peak: round(st.cu_total_max),
        interference_avg: round(st.interference),
        clients_avg: round(st.num_sta), clients_peak: st.num_sta_max,
        satisfaction_avg: round(st.satisfaction), retry_pct_avg: round(st.retry_pct),
        client_signal_avg_dbm: round(st.avg_rssi), client_rate_avg_mbps: round(st.avg_rate, 0),
        congested_days_last_7: days.bad, days_with_enough_data: days.judged,
      };
      apOut.radios.push({
        band: r.band, band_label: BAND_LABEL[r.band], channel: r.channel, channel_setting: r.channel_setting,
        width: r.width, tx_power_mode: r.tx_power_mode, tx_power_dbm: r.tx_power,
        locked: lock || (excluded ? 'excluded by user' : null), stats,
        recently_left_channels: [...moves.left.keys()],
        channel_settled_until: moves.settled ? day(moves.settled.until) : null,
      });
      if (ap.state === 1) {
        radios.push({
          ap_mac: ap.mac, ap_name: ap.name, band: r.band, channel: r.channel, width: r.width,
          tx_power_mode: r.tx_power_mode, locked: !!lock || excluded,
          avoid_channels: [...moves.left.keys()], channel_settled: !!moves.settled,
          stats: {
            cu_total: st.cu_total, interference: st.interference, num_sta: st.num_sta, satisfaction: st.satisfaction,
            retry_pct: st.retry_pct, avg_rssi: st.avg_rssi, busy_samples: st.busy_samples,
            bad_days: days.bad,
          },
        });
      }
    }
    aps.push(apOut);
  }
  const neighbors = db.prepare('SELECT essid, band, channel, width, signal FROM neighbors WHERE last_seen > ? ORDER BY signal DESC')
    .all(now() - 24 * 3600_000);
  const history = db.prepare(`SELECT id, ap_name, band, title, status, reason, result_json, created_at FROM proposals
     WHERE created_at > ? AND status NOT IN ('pending','superseded','expired') ORDER BY id DESC LIMIT 15`)
    .all(now() - 30 * 86400_000)
    .map((p) => ({ id: p.id, title: p.title, status: p.status, result: p.result_json ? JSON.parse(p.result_json).verdict : null,
      date: new Date(p.created_at).toISOString().slice(0, 10) }));

  return { aps, radios, neighbors, history };
}

export function validate(p, ctx) {
  const ap = live.aps.find((a) => a.mac === p.ap_mac);
  if (!ap) return 'unknown AP';
  if (ap.state !== 1) return 'AP offline';
  const r = ap.radios.find((x) => x.band === p.band);
  if (!r) return 'AP has no such radio';
  if (p.band === '6e') return '6 GHz radios are monitored but not tuned yet';
  if (config.agent.excludeRadios.includes(`${ap.mac}:${p.band}`.toLowerCase())) return 'radio excluded by user';
  const lock = radioLock(ap.mac, p.band);
  if (lock) return `locked (${lock})`;

  const c = p.change;
  if (c.channel === r.channel) delete c.channel;
  if (c.width === r.width) delete c.width;
  if (c.tx_power_mode === r.tx_power_mode) delete c.tx_power_mode;
  if (!Object.keys(c).length) return 'no actual change';

  const width = c.width ?? r.width ?? 20;
  if (p.band === 'ng' && width !== 20) return '2.4 GHz must stay at 20 MHz';
  if (p.band === 'na' && (width > config.agent.maxWidth5g || ![20, 40, 80, 160].includes(width))) return `width ${width} not allowed`;
  const channel = c.channel ?? r.channel;
  if (c.channel != null || c.width != null) {
    if (p.band === 'na' && !supportsWidth(channel, width)) return `channel ${channel} cannot do ${width} MHz`;
    const allowed = candidateChannels(p.band, live.channels, { allowDfs: config.agent.allowDfs, width: 20 });
    if (!allowed.includes(channel)) return `channel ${channel} not allowed`;
    if (p.band === 'na' && width > 20) {
      const allowedWide = candidateChannels('na', live.channels, { allowDfs: config.agent.allowDfs, width });
      const okGroup = allowedWide.some((ch) => overlaps(spanFor('na', ch, width), spanFor('na', channel, 20)));
      if (!okGroup) return `the ${width} MHz block around channel ${channel} is not fully allowed`;
    }
  }
  if (c.tx_power_mode && !['low', 'medium', 'high', 'auto'].includes(c.tx_power_mode)) return 'bad power mode';

  // Smart-device mode for 2.4 GHz: stability first
  if (p.band === 'ng' && config.agent.smartDeviceMode2g) {
    if (c.tx_power_mode && POWER_LEVEL[c.tx_power_mode] < POWER_LEVEL[r.tx_power_mode]) {
      return 'smart-device mode: 2.4 GHz power is never lowered (distant sensors and cameras need the signal)';
    }
    if (c.channel != null) {
      const days = badDays(ap.mac, 'ng', 7);
      if (notSustained2g({ band: 'ng', stats: { bad_days: days.bad } })) {
        return `smart-device mode: 2.4 GHz was congested on only ${days.bad} of the last 7 days ` +
          `(at least ${config.agent.problemDays2g} needed before a channel change)`;
      }
    }
  }
  if (recentlyRefused(ap.mac, p.band, c)) return 'same change was rejected or rolled back in the last 14 days';

  // No ping-pong
  if (c.channel != null) {
    const h = channelHistory(ap.mac, p.band);
    if (h.left.has(c.channel)) {
      return `no ping-pong: this radio left channel ${c.channel} on ${day(h.left.get(c.channel))}; ` +
        `it won't go back within ${config.agent.settleDays} days`;
    }
    if (h.settled) {
      return `change #${h.settled.id} made no measurable difference; leaving the channel alone until ${day(h.settled.until)}`;
    }
  }

  // Don't let two of our APs end up overlapping because of this run's changes
  // (ctx.plan holds every own radio's channel, including changes already accepted in this run)
  if (c.channel != null || c.width != null) {
    // Block only if the move increases how many of our own APs this radio overlaps
    const newSpan = spanFor(p.band, channel, width);
    const oldSpan = spanFor(p.band, r.channel, r.width);
    let before = 0;
    const after = [];
    for (const [key, other] of ctx.plan) {
      const [mac, band] = key.split('|');
      if (mac === ap.mac || band !== p.band) continue;
      const otherSpan = spanFor(band, other.channel, other.width);
      if (overlaps(oldSpan, otherSpan)) before++;
      if (overlaps(newSpan, otherSpan)) after.push(`${other.name} (ch ${other.channel})`);
    }
    if (after.length > before) return `would overlap more of your own APs: ${after.join(', ')}`;
  }
  ctx.plan.set(`${ap.mac}|${p.band}`, { channel, width, name: ap.name });
  return null;
}

/** Run a full analysis. trigger: 'schedule' | 'manual' */
export async function analyze(trigger = 'schedule') {
  if (running) return { skipped: 'analysis already running' };
  if (!live.aps.length) return { skipped: 'no data from controller yet' };
  running = true;
  try {
    expireOldProposals();
    const snap = buildSnapshot();
    const { candidates, scores } = runRules({
      radios: snap.radios,
      neighbors: snap.neighbors,
      available: live.channels,
      apCount: live.aps.filter((a) => a.state === 1).length,
    });

    let final = candidates;
    let source = 'rules';
    let summary = candidates.length
      ? `Rule engine found ${candidates.length} possible improvement(s).`
      : 'Rule engine found nothing worth changing.';
    let health = null;

    if (aiEnabled()) {
      try {
        const ai = await aiReview({
          generated_at: new Date().toISOString(),
          lookback_hours: config.agent.lookbackHours,
          constraints: {
            allow_dfs: config.agent.allowDfs,
            max_width_5g: config.agent.maxWidth5g,
            available_channels: live.channels,
            max_changes_per_night: config.agent.maxChangesPerWindow,
            cooldown_hours: { '2.4 GHz': cooldownHoursFor('ng'), '5 GHz': cooldownHoursFor('na') },
            ...(config.agent.smartDeviceMode2g ? {
              band_roles: {
                '2.4 GHz': 'smart-home devices (sensors, plugs, cameras): stability first, link speed irrelevant',
                '5 GHz': 'daily-use devices (phones, laptops): speed matters',
              },
              smart_device_mode_2g: {
                min_congested_days_for_channel_change: config.agent.problemDays2g,
                power_may_be_lowered: false,
              },
            } : {}),
          },
          access_points: snap.aps,
          neighbor_networks: snap.neighbors.slice(0, 40), // the strongest 40 are what matter
          channel_scores_lower_is_better: scores,
          rule_engine_candidates: candidates.map(({ ap_mac, ap_name, band, change, reason }) => ({ ap_mac, ap_name, band, change, reason })),
          recent_change_history: snap.history,
        });
        source = 'ai';
        summary = ai.summary;
        health = ai.health;
        final = ai.proposals.map((p) => {
          const ap = live.aps.find((a) => a.mac === p.ap_mac);
          const change = {};
          if (p.channel != null) change.channel = p.channel;
          if (p.width != null) change.width = p.width;
          if (p.tx_power_mode != null) change.tx_power_mode = p.tx_power_mode;
          return { source: 'ai', ap_mac: p.ap_mac, ap_name: ap?.name || p.ap_mac, band: p.band, change,
            reason: p.reason, expected: p.expected_impact, confidence: p.confidence };
        });
        logEvent('info', `Claude analysis done (${ai.usage?.input_tokens ?? '?'} in / ${ai.usage?.output_tokens ?? '?'} out tokens)`);
      } catch (err) {
        logEvent('warn', `Claude analysis failed, using rule engine only: ${err.message}`);
      }
    }

    // Guardrails
    const ctx = {
      plan: new Map(snap.radios.map((r) => [`${r.ap_mac}|${r.band}`, { channel: r.channel, width: r.width, name: r.ap_name }])),
    };
    const accepted = [];
    const dropped = [];
    for (const p of final) {
      // describe the change before validate() trims no-op fields from it
      const title = describeProposal(p);
      const problem = validate(p, ctx);
      if (problem) dropped.push({ title, problem });
      else accepted.push(p);
    }

    // A suggestion identical to one already waiting for you is kept as-is (no duplicate, no new Discord message)
    const created = [];
    const unchanged = [];
    for (const p of accepted) {
      const same = findIdenticalPending(p);
      if (same) unchanged.push({ id: same.id, title: same.title });
      else created.push(createProposal(p));
    }

    db.prepare('INSERT INTO analyses (ts, source, summary, raw) VALUES (?, ?, ?, ?)')
      .run(now(), source, summary, JSON.stringify({ health, trigger, candidates, final, dropped, scores,
        created: created.map((p) => ({ id: p.id, title: p.title })), unchanged }));

    logEvent('info', `Analysis (${source}, ${trigger}): ${created.length} new, ${unchanged.length} still waiting, ${dropped.length} blocked by safety rules`, { dropped });
    for (const d of dropped) logEvent('info', `Blocked: ${d.title} — ${d.problem}`);
    if (created.length || trigger === 'manual') {
      await notify.analysis({ summary, health, source, created, unchanged, dropped });
    }
    for (const p of created) await notify.proposal(p);
    return { source, summary, health, created: created.map((p) => p.id), unchanged, dropped };
  } finally {
    running = false;
  }
}

function describeProposal(p) {
  const ap = live.aps.find((a) => a.mac === p.ap_mac);
  const r = ap?.radios.find((x) => x.band === p.band);
  if (!r) return `${p.ap_name} · ${BAND_LABEL[p.band] || p.band}`;
  return describeChange({ ap_name: ap.name, band: p.band, channel: r.channel, width: r.width, tx_power_mode: r.tx_power_mode }, p.change);
}

function findIdenticalPending(p) {
  const same = (a, b) => ['channel', 'width', 'tx_power_mode'].every((k) => (a[k] ?? null) === (b[k] ?? null));
  return db.prepare("SELECT * FROM proposals WHERE ap_mac = ? AND band = ? AND status = 'pending'")
    .all(p.ap_mac, p.band).map(hydrate).find((x) => same(x.change, p.change));
}

function createProposal(p) {
  const ap = live.aps.find((a) => a.mac === p.ap_mac);
  const r = ap.radios.find((x) => x.band === p.band);
  const current = { ap_name: ap.name, band: p.band, channel: r.channel, width: r.width, tx_power_mode: r.tx_power_mode };

  // supersede older pending proposals for the same radio
  const old = db.prepare("SELECT id FROM proposals WHERE ap_mac = ? AND band = ? AND status = 'pending'").all(p.ap_mac, p.band);
  for (const o of old) {
    updateProposal(o.id, { status: 'superseded' });
    notify.proposalUpdated(getProposal(o.id));
  }

  const status = config.agent.autonomy === 'auto' ? 'approved' : 'pending';
  const res = db.prepare(`INSERT INTO proposals (created_at, status, source, ap_mac, ap_name, band, change_json, previous_json,
      title, reason, expected, confidence, decided_by, decided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(now(), status, p.source, p.ap_mac, ap.name, p.band, JSON.stringify(p.change),
      JSON.stringify({ channel: r.channel, width: r.width, tx_power_mode: r.tx_power_mode }),
      describeChange(current, p.change), p.reason, p.expected, p.confidence,
      status === 'approved' ? 'auto' : null, status === 'approved' ? now() : null);
  const created = getProposal(Number(res.lastInsertRowid));
  logEvent('change', `New proposal #${created.id}: ${created.title}`);
  return created;
}

export function expireOldProposals() {
  const cutoff = now() - config.agent.proposalExpiryHours * 3600_000;
  const rows = db.prepare("SELECT id FROM proposals WHERE status = 'pending' AND created_at < ?").all(cutoff);
  for (const r of rows) {
    updateProposal(r.id, { status: 'expired' });
    notify.proposalUpdated(getProposal(r.id));
  }
}

export function listProposals(limit = 100) {
  return db.prepare('SELECT * FROM proposals ORDER BY id DESC LIMIT ?').all(limit).map(hydrate);
}

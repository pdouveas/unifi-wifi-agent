// Deterministic RF rules. Produces candidate changes plus per-channel scores that the AI layer also sees.
import { config } from '../config.js';
import { spanFor, overlaps, candidateChannels, signalWeight, BAND_LABEL } from './channels.js';
import { isCongested } from './thresholds.js';

/** Smart-device mode: is this a 2.4 GHz radio whose problem has NOT lasted long enough to justify a channel change? */
export function notSustained2g(r) {
  return r.band === 'ng' && config.agent.smartDeviceMode2g && (r.stats.bad_days ?? 0) < config.agent.problemDays2g;
}

const OWN_AP_PENALTY = 30;

/** Interference score for putting `apMac`'s radio on `ch`/`width`, given neighbours and our other APs' planned channels. */
export function scoreChannel({ band, ch, width, apMac, neighbors, plan }) {
  const span = spanFor(band, ch, width);
  let score = 0;
  const contributors = [];
  for (const n of neighbors) {
    if (n.band !== band) continue;
    if (!overlaps(span, spanFor(band, n.channel, n.width))) continue;
    const w = signalWeight(n.signal);
    if (w > 0) {
      score += w;
      contributors.push(`${n.essid} (ch ${n.channel}, ${n.signal} dBm)`);
    }
  }
  for (const [key, p] of plan) {
    const [mac, b] = key.split('|');
    if (b !== band || mac === apMac) continue;
    if (overlaps(span, spanFor(band, p.channel, p.width))) {
      score += OWN_AP_PENALTY;
      contributors.push(`your ${p.name} (ch ${p.channel})`);
    }
  }
  return { score: Math.round(score), contributors };
}

/**
 * radios: [{ap_mac, ap_name, band, channel, width, tx_power_mode, stats, locked}]
 * Returns { candidates, scores } where scores[key] = [{channel, width, score}]
 */
export function runRules({ radios, neighbors, available, apCount }) {
  const { allowDfs, maxWidth5g } = config.agent;
  const plan = new Map(radios.map((r) => [`${r.ap_mac}|${r.band}`, { channel: r.channel, width: r.width, name: r.ap_name }]));
  const candidates = [];
  const scores = {};

  // Busiest radios first: they get first pick of clean channels.
  const ordered = [...radios].sort((a, b) => (b.stats.num_sta || 0) - (a.stats.num_sta || 0));

  for (const r of ordered) {
    const key = `${r.ap_mac}|${r.band}`;
    if (!r.channel || r.band === '6e') continue;
    const s = r.stats;
    const change = {};
    const why = [];
    const expect = [];

    // ---- width ----
    let width = r.width || 20;
    if (r.band === 'ng' && width > 20) {
      change.width = 20;
      why.push(`2.4 GHz at ${width} MHz overlaps most of the band`);
      expect.push('less 2.4 GHz interference for you and neighbours');
      width = 20;
    }
    if (r.band === 'na' && width > maxWidth5g) {
      change.width = maxWidth5g;
      why.push(`width ${width} MHz exceeds the configured maximum of ${maxWidth5g} MHz`);
      width = maxWidth5g;
    }

    // ---- channel ----
    const cur = scoreChannel({ band: r.band, ch: r.channel, width, apMac: r.ap_mac, neighbors, plan });
    const opts = candidateChannels(r.band, available, { allowDfs, width }).map((ch) => ({
      channel: ch, width, ...scoreChannel({ band: r.band, ch, width, apMac: r.ap_mac, neighbors, plan }),
    }));
    // In 5 GHz also consider a narrower width when the wide channel is dirty
    if (r.band === 'na' && width >= 80) {
      for (const ch of candidateChannels('na', available, { allowDfs, width: 40 })) {
        opts.push({ channel: ch, width: 40, ...scoreChannel({ band: 'na', ch, width: 40, apMac: r.ap_mac, neighbors, plan }) });
      }
    }
    if (r.band === 'na' && width < Math.min(80, maxWidth5g)) {
      for (const ch of candidateChannels('na', available, { allowDfs, width: 80 })) {
        opts.push({ channel: ch, width: 80, ...scoreChannel({ band: 'na', ch, width: 80, apMac: r.ap_mac, neighbors, plan }) });
      }
    }
    opts.sort((a, b) => a.score - b.score || b.width - a.width);
    scores[key] = opts.slice(0, 8).map(({ channel, width: w, score }) => ({ channel, width: w, score }));

    const congested = isCongested(s);
    // No ping-pong: staying on the current channel is always allowed; moving is not if the radio is settled
    // (a recent move made no difference) or if the target is a channel it left recently
    const allowed = (o) => o.channel === r.channel || (!r.channel_settled && !(r.avoid_channels || []).includes(o.channel));
    const sameWidthBest = opts.find((o) => o.width === width && allowed(o));
    let target = null;

    if (r.locked) {
      // cooldown: only report scores
    } else if (congested && sameWidthBest && sameWidthBest.channel !== r.channel &&
        cur.score - sameWidthBest.score >= 10 && sameWidthBest.score <= cur.score * 0.6) {
      target = sameWidthBest;
    }
    // 5 GHz: wide channel is dirty but a 40 MHz one is much cleaner
    if (!r.locked && r.band === 'na' && width >= 80 && congested) {
      const best40 = opts.find((o) => o.width === 40 && allowed(o));
      const bestWide = target || { score: cur.score };
      if (best40 && best40.score + 15 <= bestWide.score) target = best40;
    }
    // 5 GHz: currently narrow, clean 80 MHz available and air is quiet -> more speed
    if (!r.locked && r.band === 'na' && width < 80 && maxWidth5g >= 80 && (s.interference ?? 100) < 15) {
      const best80 = opts.find((o) => o.width === 80 && allowed(o));
      if (best80 && best80.score <= 8) target = best80;
    }
    // Smart-device mode: every 2.4 GHz channel change disconnects all smart devices → only for lasting problems
    if (target && notSustained2g(r)) target = null;

    if (target) {
      if (target.channel !== r.channel) {
        change.channel = target.channel;
        why.push(`channel ${r.channel} is ${Math.round(s.cu_total ?? 0)}% busy (${Math.round(s.interference ?? 0)}% from others); interference score ${cur.score} vs ${target.score} on ch ${target.channel}` +
          (cur.contributors.length ? ` — currently overlapping ${cur.contributors.slice(0, 3).join(', ')}` : ''));
      }
      if (target.width !== width) {
        change.width = target.width;
        why.push(target.width > width
          ? `air is quiet and ch ${target.channel} has a clean ${target.width} MHz block`
          : `a clean ${target.width} MHz channel beats a crowded ${width} MHz one`);
      }
      expect.push(target.width > width ? 'higher client link speeds' : 'lower channel utilisation and fewer retries');
      plan.set(key, { ...plan.get(key), channel: target.channel, width: target.width });
    }

    // ---- transmit power ----
    if (!r.locked) {
      // (never in smart-device mode: distant sensors and cameras need the 2.4 GHz signal)
      if (r.band === 'ng' && !config.agent.smartDeviceMode2g && apCount >= 2 && ['high', 'auto'].includes(r.tx_power_mode)) {
        change.tx_power_mode = 'medium';
        why.push(`2.4 GHz at ${r.tx_power_mode} power with ${apCount} APs makes cells overlap and keeps clients on the slow band`);
        expect.push('more clients choose 5 GHz, less co-channel contention');
      }
      if (r.band === 'na' && s.avg_rssi != null && s.avg_rssi < -72 && (s.busy_samples ?? 0) >= 10 &&
          ['low', 'medium'].includes(r.tx_power_mode)) {
        change.tx_power_mode = 'high';
        why.push(`clients average ${Math.round(s.avg_rssi)} dBm on 5 GHz, which is weak`);
        expect.push('stronger 5 GHz signal and faster rates at the edges');
      }
    }

    if (Object.keys(change).length) {
      candidates.push({
        source: 'rules',
        ap_mac: r.ap_mac,
        ap_name: r.ap_name,
        band: r.band,
        change,
        title: describeChange(r, change),
        reason: why.join('; '),
        expected: [...new Set(expect)].join('; '),
        confidence: congested ? 'high' : 'medium',
      });
    }
  }
  return { candidates, scores };
}

export function describeChange(current, change) {
  const parts = [];
  if (change.channel != null) parts.push(`channel ${current.channel} → ${change.channel}`);
  if (change.width != null) parts.push(`width ${current.width} → ${change.width} MHz`);
  if (change.tx_power_mode) parts.push(`power ${current.tx_power_mode} → ${change.tx_power_mode}`);
  return `${current.ap_name} · ${BAND_LABEL[current.band]}: ${parts.join(', ')}`;
}

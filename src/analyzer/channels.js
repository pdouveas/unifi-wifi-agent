// Wi-Fi channel math: frequency spans, bonding groups, overlap tests.

export const BAND_LABEL = { ng: '2.4 GHz', na: '5 GHz', '6e': '6 GHz' };

const G40 = [[36, 40], [44, 48], [52, 56], [60, 64], [100, 104], [108, 112], [116, 120], [124, 128], [132, 136], [140, 144], [149, 153], [157, 161]];
const G80 = [[36, 48], [52, 64], [100, 112], [116, 128], [132, 144], [149, 161]];
const G160 = [[36, 64], [100, 128]];

export const DFS_5G = new Set([52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144]);

function freq(band, ch) {
  if (band === 'ng') return ch === 14 ? 2484 : 2407 + 5 * ch;
  if (band === '6e') return 5950 + 5 * ch;
  return 5000 + 5 * ch;
}

/** The 5 GHz channel group [first, last] that a primary channel bonds into at the given width. */
export function bondGroup(ch, width) {
  const table = width >= 160 ? G160 : width >= 80 ? G80 : width >= 40 ? G40 : null;
  if (!table) return [ch, ch];
  return table.find(([a, b]) => ch >= a && ch <= b) || [ch, ch];
}

/** [lowMHz, highMHz] occupied by a radio. */
export function spanFor(band, ch, width = 20) {
  ch = Number(ch);
  width = Number(width) || 20;
  if (band === 'ng') {
    const f = freq(band, ch);
    return width >= 40 ? [f - 10, f + 30] : [f - 11, f + 11]; // 2.4 GHz channels are ~22 MHz wide
  }
  if (band === 'na') {
    const [a, b] = bondGroup(ch, width);
    return [freq(band, a) - 10, freq(band, b) + 10];
  }
  const f = freq(band, ch);
  return [f - width / 2, f + width / 2];
}

export function overlaps([a1, b1], [a2, b2]) {
  return a1 < b2 && a2 < b1;
}

/** Can this primary channel be used at this width (does it have a full bonding group)? */
export function supportsWidth(ch, width) {
  if (width <= 20) return true;
  const [a, b] = bondGroup(ch, width);
  return a !== b;
}

/** Candidate primary channels for a band, given what the controller allows. */
export function candidateChannels(band, available, { allowDfs, width }) {
  if (band === 'ng') {
    const allowed = available?.ng?.length ? available.ng : [1, 6, 11];
    return [1, 6, 11].filter((c) => allowed.includes(c));
  }
  if (band === 'na') {
    let list = available?.na?.length ? [...available.na] : [36, 40, 44, 48, 149, 153, 157, 161];
    if (allowDfs) list = list.concat(available?.na_dfs || [...DFS_5G]);
    list = list.filter((c) => allowDfs || !DFS_5G.has(c));
    // only one primary per bonding group is needed for scoring: use the group's first channel
    const seen = new Set();
    const out = [];
    for (const c of list.sort((a, b) => a - b)) {
      if (!supportsWidth(c, width)) continue;
      const g = bondGroup(c, width).join('-');
      if (width > 20 && seen.has(g)) continue;
      // every channel in the group must be allowed
      const [a, b] = bondGroup(c, width);
      let ok = true;
      for (let x = a; x <= b; x += 4) if (!list.includes(x)) ok = false;
      if (!ok) continue;
      seen.add(g);
      out.push(c);
    }
    return out;
  }
  return available?.['6e'] || [];
}

/** Convert a neighbour signal (dBm) into an interference weight 0..~40. */
export function signalWeight(dbm) {
  if (dbm == null) return 0;
  return Math.max(0, dbm + 92); // -92 dBm and below ≈ harmless, -52 dBm ≈ 40
}

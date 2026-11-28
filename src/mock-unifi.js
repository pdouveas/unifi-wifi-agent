// Simulated UniFi controller with 3 x U6+ access points and noisy neighbours.
// Used with MOCK_MODE=true (or `npm run mock`) to try the agent without touching a real network.
import { normalizeAp } from './unifi.js';
import { spanFor, overlaps } from './analyzer/channels.js';

const rnd = (a, b) => a + Math.random() * (b - a);

const NEIGHBORS = [
  { bssid: '11:22:33:00:00:01', essid: 'Neighbour-A', band: 'ng', channel: 1, width: 20, signal: -58 },
  { bssid: '11:22:33:00:00:02', essid: 'Neighbour-B', band: 'ng', channel: 6, width: 20, signal: -66 },
  { bssid: '11:22:33:00:00:03', essid: 'Neighbour-C', band: 'ng', channel: 11, width: 20, signal: -80 },
  { bssid: '11:22:33:00:00:04', essid: 'Neighbour-A-5G', band: 'na', channel: 36, width: 80, signal: -61 },
  { bssid: '11:22:33:00:00:05', essid: 'Neighbour-B-5G', band: 'na', channel: 44, width: 80, signal: -70 },
  { bssid: '11:22:33:00:00:06', essid: 'Printer-Direct-5G', band: 'na', channel: 40, width: 20, signal: -74 },
  { bssid: '11:22:33:00:00:07', essid: 'Neighbour-C-5G', band: 'na', channel: 100, width: 80, signal: -85 },
];

export class MockUnifi {
  constructor() {
    this.aps = [
      mkAp('64:00:00:00:00:01', 'AP Living Room', { ng: [6, 20, 'high'], na: [36, 80, 'high'] }, 9),
      mkAp('64:00:00:00:00:02', 'AP Office', { ng: [6, 20, 'high'], na: [44, 80, 'auto'] }, 6),
      mkAp('64:00:00:00:00:03', 'AP Upstairs', { ng: [11, 20, 'high'], na: [149, 80, 'medium'] }, 4),
    ];
    this.counters = new Map();
  }

  async login() {}

  async reconnect() {}

  async getRawDevices() {
    const hour = new Date().getHours();
    const busy = hour >= 18 && hour <= 23 ? 1.4 : hour < 7 ? 0.4 : 1;
    return this.aps.map((ap) => {
      const stats = ap.radio_table.map((r) => {
        const neighbourLoad = NEIGHBORS.filter((n) => n.band === r.radio)
          .filter((n) => overlaps(spanFor(r.radio, r.channel, r.ht), spanFor(n.band, n.channel, n.width)))
          .reduce((s, n) => s + Math.max(0, (n.signal + 92) * 0.9), 0);
        const ownOverlap = this.aps.filter((o) => o !== ap).some((o) => {
          const or = o.radio_table.find((x) => x.radio === r.radio);
          return overlaps(spanFor(r.radio, r.channel, r.ht), spanFor(r.radio, or.channel, or.ht));
        }) ? 15 : 0;
        const sta = Math.max(0, Math.round(ap.baseClients[r.radio] * busy + rnd(-1, 1)));
        const self = Math.min(40, sta * 2.2 + rnd(0, 4));
        const interference = Math.min(85, (neighbourLoad + ownOverlap) * busy + rnd(0, 6));
        const total = Math.min(98, self + interference);
        const key = ap.mac + r.radio;
        const c = this.counters.get(key) || { pk: 0, rt: 0 };
        const packets = Math.round(sta * 4000 + 500);
        c.pk += packets;
        c.rt += Math.round(packets * (0.02 + interference / 450));
        this.counters.set(key, c);
        return {
          radio: r.radio,
          channel: r.channel,
          cu_total: Math.round(total),
          cu_self_rx: Math.round(self * 0.4),
          cu_self_tx: Math.round(self * 0.6),
          num_sta: sta,
          satisfaction: sta ? Math.round(Math.max(40, 99 - interference * 0.5 + rnd(-3, 3))) : -1,
          tx_packets: c.pk,
          tx_retries: c.rt,
          tx_power: { high: r.radio === 'ng' ? 22 : 26, medium: r.radio === 'ng' ? 17 : 21, low: 12, auto: r.radio === 'ng' ? 22 : 26 }[r.tx_power_mode],
        };
      });
      return { ...ap, radio_table_stats: stats, num_sta: stats.reduce((s, x) => s + x.num_sta, 0) };
    });
  }

  async getAccessPoints() {
    return (await this.getRawDevices()).map(normalizeAp);
  }

  async getClients() {
    const devs = await this.getRawDevices();
    const out = [];
    for (const d of devs) {
      for (const s of d.radio_table_stats) {
        const r = d.radio_table.find((x) => x.radio === s.radio);
        const powerBoost = { high: 0, auto: 0, medium: -4, low: -9 }[r.tx_power_mode];
        for (let i = 0; i < s.num_sta; i++) {
          const sig = Math.round(rnd(-75, -45) + powerBoost * 0.5);
          const maxRate = s.radio === 'ng' ? 287 : r.ht >= 80 ? 1201 : r.ht >= 40 ? 574 : 287;
          out.push({
            mac: `aa:bb:${d.mac.slice(-2)}:${s.radio}:${i}`,
            name: `client-${d.name.split(' ')[1]}-${s.radio}-${i}`,
            ap_mac: d.mac,
            band: s.radio,
            channel: s.channel,
            signal: sig,
            tx_rate: Math.round(maxRate * Math.min(1, Math.max(0.1, (sig + 85) / 40)) * (1 - s.cu_total / 200)),
            rx_rate: Math.round(maxRate * 0.7),
            satisfaction: s.satisfaction > 0 ? s.satisfaction : null,
          });
        }
      }
    }
    return out;
  }

  async getNeighbors() {
    return NEIGHBORS.map((n) => ({ ...n, signal: n.signal + Math.round(rnd(-2, 2)), seen_by: this.aps[0].mac }));
  }

  async getAvailableChannels() {
    return {
      ng: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      na: [36, 40, 44, 48, 149, 153, 157, 161, 165],
      na_dfs: [52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140],
      '6e': [],
      country: 'Mock',
    };
  }

  async applyRadioChange(apMac, band, change) {
    const ap = this.aps.find((a) => a.mac === apMac);
    if (!ap) throw new Error('AP not found');
    const r = ap.radio_table.find((x) => x.radio === band);
    const previous = { channel: r.channel, width: r.ht, tx_power_mode: r.tx_power_mode };
    if (change.channel != null) r.channel = Number(change.channel);
    if (change.width != null) r.ht = Number(change.width);
    if (change.tx_power_mode) r.tx_power_mode = change.tx_power_mode;
    return previous;
  }
}

function mkAp(mac, name, radios, clients) {
  return {
    _id: 'mock' + mac.replace(/:/g, ''),
    mac,
    name,
    model: 'U6+',
    type: 'uap',
    ip: '192.168.1.' + (10 + Number(mac.slice(-1))),
    state: 1,
    version: '6.7.31',
    uptime: 86400 * 3,
    baseClients: { ng: Math.round(clients * 0.3), na: Math.round(clients * 0.7) },
    radio_table: Object.entries(radios).map(([radio, [channel, ht, tx_power_mode]]) => ({ radio, channel, ht, tx_power_mode })),
  };
}

// UniFi Network Application client (self-hosted controller, classic API on :8443).
// Also works with UniFi OS consoles (auto-detected: /api/auth/login + /proxy/network prefix).
import { Agent, buildConnector, fetch } from 'undici';
import { config } from './config.js';
import { kvGet, kvSet, logEvent } from './db.js';

const BANDS = ['ng', 'na', '6e'];

/**
 * The controller uses a self-signed certificate, so normal validation can't be used. Instead the certificate's
 * SHA-256 fingerprint is pinned: taken from UNIFI_CERT_FINGERPRINT, or learned on the first connection and stored.
 * Any other certificate is refused BEFORE the password is sent, which stops someone on the network from
 * impersonating the controller.
 */
function pinnedConnector(client) {
  // maxCachedSessions: 0 → no TLS session resumption. A resumed session doesn't present the certificate again,
  // so it could not be checked against the pin. Every connection does a full handshake instead.
  const base = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 });
  return (opts, callback) => {
    base(opts, (err, socket) => {
      if (err) return callback(err);
      const seen = socket.getPeerCertificate?.()?.fingerprint256;
      const expected = config.unifi.certFingerprint || kvGet('unifi_cert_fingerprint');
      if (!seen) {
        socket.destroy();
        return callback(new Error('Controller presented no certificate'));
      }
      if (!expected) {
        kvSet('unifi_cert_fingerprint', seen);
        logEvent('warn', `Trusting the controller certificate from now on (SHA-256 ${seen}). If you didn't expect this, check it against the certificate shown by your browser on the controller page.`);
      } else if (seen !== expected) {
        socket.destroy();
        return callback(new Error(`Controller certificate changed! Expected ${expected}, got ${seen}. ` +
          'If you replaced or renewed the certificate yourself, set UNIFI_CERT_FINGERPRINT to the new value in .env. Otherwise someone may be impersonating your controller.'));
      }
      client.certFingerprint = seen;
      callback(null, socket);
    });
  };
}

/** The controller should answer with a list. While it is starting up it may send nothing: say so clearly. */
function asList(data, what) {
  if (Array.isArray(data)) return data;
  throw new Error(`The controller returned no data for ${what} (it may still be starting up). Retrying on the next poll.`);
}

/** Turn undici's generic "fetch failed" into the real reason plus what to check. */
export function explainNetworkError(err, url) {
  const cause = err.cause || err;
  const code = cause.code || cause.name || '';
  const where = url.replace(/^https?:\/\//, '');
  if (/certificate changed/i.test(cause.message || '')) return cause.message;
  switch (code) {
    case 'ECONNREFUSED':
      return `Connection refused by ${where}: nothing is listening there. Check UNIFI_URL (address and port 8443) and that the controller is running.`;
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'TimeoutError':
    case 'AbortError':
      return `No answer from ${where} (timeout). Something is blocking the connection: a firewall, or the network setup when the agent runs in Docker on the same NAS as the controller.`;
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `Cannot reach ${where} (host unreachable). If the controller container has its own IP (macvlan), other containers on the same NAS can't reach it: see Troubleshooting in the README.`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `The name in UNIFI_URL (${where}) can't be resolved. Use the controller's IP address.`;
    case 'ECONNRESET':
    case 'UND_ERR_SOCKET':
      return `The connection to ${where} was cut off. Check that UNIFI_URL starts with https:// and uses the right port.`;
    default:
      return `Cannot connect to ${where}: ${cause.message || err.message}${code ? ` (${code})` : ''}`;
  }
}

export class UnifiClient {
  constructor({ url, username, password, site, verifyTls }) {
    this.url = url;
    this.username = username;
    this.password = password;
    this.site = site;
    this.certFingerprint = null;
    this.verifyTls = verifyTls;
    this.dispatcher = this._makeDispatcher();
    this.cookies = new Map();
    this.csrf = null;
    this.prefix = ''; // '' for classic, '/proxy/network' for UniFi OS
    this.loggedIn = false;
  }

  _makeDispatcher() {
    // Don't keep idle connections for long: the controller closes them after a while, and reusing one it just
    // closed fails with "fetch failed". Polls are 60 s apart, so each poll simply opens a fresh connection.
    const keepAlive = { keepAliveTimeout: 4_000, keepAliveMaxTimeout: 4_000 };
    return this.verifyTls
      ? new Agent({ ...keepAlive, connect: { rejectUnauthorized: true } })
      : new Agent({ ...keepAlive, connect: pinnedConnector(this) });
  }

  /** Drop all connections and the login session, and allow an immediate new login (dashboard "Reconnect"). */
  async reconnect() {
    const old = this.dispatcher;
    this.dispatcher = this._makeDispatcher();
    old.destroy().catch(() => {});
    this.cookies.clear();
    this.csrf = null;
    this.loggedIn = false;
    this.loginBlockedUntil = 0;
  }

  _cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  _storeCookies(res) {
    for (const c of res.headers.getSetCookie?.() || []) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    const csrf = res.headers.get('x-csrf-token') || res.headers.get('x-updated-csrf-token');
    if (csrf) this.csrf = csrf;
  }

  async _raw(method, path, body) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookies.size) headers.Cookie = this._cookieHeader();
    if (this.csrf) headers['X-Csrf-Token'] = this.csrf;
    let res;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await fetch(this.url + path, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          dispatcher: this.dispatcher,
          signal: AbortSignal.timeout(20000),
        });
        break;
      } catch (err) {
        // A connection the controller had already closed: retry once on a fresh connection
        const code = err.cause?.code || '';
        const stale = ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'UND_ERR_CLOSED'].includes(code);
        if (stale && attempt === 1) continue;
        throw new Error(explainNetworkError(err, this.url));
      }
    }
    this._storeCookies(res);
    return res;
  }

  async login() {
    if (!this.username || !this.password) {
      throw new Error('UNIFI_USERNAME or UNIFI_PASSWORD is empty in .env: fill in the local account you created for the agent, then restart it.');
    }
    // After a failed login, wait before trying again: hammering the controller with bad logins can get the
    // agent temporarily blocked.
    const wait = (this.loginBlockedUntil || 0) - Date.now();
    if (wait > 0) {
      throw new Error(`${this.lastLoginError} (next login attempt in ${Math.ceil(wait / 60_000)} min)`);
    }
    try {
      await this._login();
      this.loginBlockedUntil = 0;
    } catch (err) {
      this.lastLoginError = err.message;
      this.loginBlockedUntil = Date.now() + 5 * 60_000;
      throw err;
    }
  }

  async _login() {
    this.cookies.clear();
    this.csrf = null;
    // Classic standalone controller
    let res = await this._raw('POST', '/api/login', { username: this.username, password: this.password, remember: true });
    if (res.ok) {
      this.prefix = '';
      this.loggedIn = true;
      return;
    }
    const classicStatus = res.status;
    // UniFi OS console
    if (classicStatus === 404) {
      res = await this._raw('POST', '/api/auth/login', { username: this.username, password: this.password, rememberMe: true });
      if (res.ok) {
        this.prefix = '/proxy/network';
        this.loggedIn = true;
        return;
      }
    }
    const text = await res.text().catch(() => '');
    let msg = '';
    try { msg = JSON.parse(text)?.meta?.msg || ''; } catch {}
    const hint = {
      'api.err.InvalidPayload': 'the controller rejected the login request; usually the password is empty or contains characters that got lost',
      'api.err.Invalid': 'wrong username or password (it must be a LOCAL account, not your Ubiquiti cloud login)',
      'api.err.Ubic2faTokenRequired': 'this account uses two-factor authentication; create a local account without 2FA for the agent',
      'api.err.LoginRequired': 'the controller did not accept the session',
    }[msg] || (res.status === 429 ? 'too many login attempts; the controller is temporarily blocking logins' : '');
    throw new Error(`UniFi login failed (HTTP ${res.status}${msg ? `, ${msg}` : ''})${hint ? `: ${hint}` : `: ${text.slice(0, 200)}`}`);
  }

  async request(method, path, body, retry = true) {
    if (!this.loggedIn) await this.login();
    const res = await this._raw(method, this.prefix + path, body);
    if ((res.status === 401 || res.status === 403) && retry) {
      this.loggedIn = false;
      return this.request(method, path, body, false);
    }
    const json = await res.json().catch(() => null);
    if (!res.ok || (json?.meta && json.meta.rc !== 'ok')) {
      throw new Error(`UniFi ${method} ${path} failed (HTTP ${res.status}): ${json?.meta?.msg || ''}`);
    }
    return json?.data ?? json;
  }

  sitePath(p) {
    return `/api/s/${encodeURIComponent(this.site)}${p}`;
  }

  // ---------- Normalized readers ----------

  async getRawDevices() {
    const data = asList(await this.request('GET', this.sitePath('/stat/device')), 'devices');
    return data.filter((d) => d.type === 'uap');
  }

  async getAccessPoints() {
    const devices = await this.getRawDevices();
    return devices.map(normalizeAp);
  }

  async getClients() {
    const data = asList(await this.request('GET', this.sitePath('/stat/sta')), 'clients');
    return data
      .filter((c) => !c.is_wired && c.ap_mac)
      .map((c) => ({
        mac: c.mac,
        name: c.name || c.hostname || c.mac,
        ap_mac: c.ap_mac,
        band: c.radio,
        channel: c.channel,
        signal: typeof c.signal === 'number' ? c.signal : (typeof c.rssi === 'number' ? c.rssi - 95 : null),
        tx_rate: c.tx_rate ? c.tx_rate / 1000 : null, // Mbps
        rx_rate: c.rx_rate ? c.rx_rate / 1000 : null,
        satisfaction: typeof c.satisfaction === 'number' && c.satisfaction >= 0 ? c.satisfaction : null,
        essid: c.essid,
      }));
  }

  async getNeighbors() {
    let data;
    try {
      data = await this.request('POST', this.sitePath('/stat/rogueap'), { within: 24 });
    } catch {
      data = await this.request('GET', this.sitePath('/stat/rogueap'));
    }
    return asList(data, 'neighbouring networks')
      .filter((n) => n.channel)
      .map((n) => ({
        bssid: n.bssid,
        essid: n.essid || '(hidden)',
        band: n.radio || (n.channel > 14 ? 'na' : 'ng'),
        channel: Number(n.channel),
        width: Number(n.bw || n.ht || 20) || 20,
        signal: typeof n.signal === 'number' ? n.signal : (typeof n.rssi === 'number' ? n.rssi - 95 : -90),
        seen_by: n.ap_mac,
      }));
  }

  async getAvailableChannels() {
    try {
      const data = await this.request('GET', this.sitePath('/stat/current-channel'));
      const d = Array.isArray(data) ? data[0] : data;
      if (!d) return null;
      return {
        ng: (d.channels_ng || []).map(Number),
        na: (d.channels_na || []).map(Number),
        na_dfs: (d.channels_na_dfs || []).map(Number),
        '6e': (d.channels_6e || []).map(Number),
        country: d.name || d.key,
      };
    } catch {
      return null;
    }
  }

  // ---------- Writer ----------

  /**
   * Change one radio of an AP. change = { channel?, width?, tx_power_mode? }
   * Returns the previous values so they can be restored.
   */
  async applyRadioChange(apMac, band, change) {
    const devices = await this.getRawDevices();
    const dev = devices.find((d) => d.mac === apMac);
    if (!dev) throw new Error(`AP ${apMac} not found on controller`);
    const radioTable = structuredClone(dev.radio_table || []);
    const r = radioTable.find((x) => x.radio === band);
    if (!r) throw new Error(`AP ${dev.name || apMac} has no ${band} radio`);

    const previous = {
      channel: r.channel,
      width: r.ht,
      tx_power_mode: r.tx_power_mode,
    };
    if (change.channel !== undefined && change.channel !== null) r.channel = keepType(r.channel, change.channel);
    if (change.width !== undefined && change.width !== null) r.ht = keepType(r.ht, change.width);
    if (change.tx_power_mode) r.tx_power_mode = change.tx_power_mode;

    await this.request('PUT', this.sitePath(`/rest/device/${dev._id}`), { radio_table: radioTable });
    return previous;
  }
}

function keepType(original, value) {
  if (value === 'auto') return 'auto';
  return typeof original === 'string' ? String(value) : Number(value);
}

export function normalizeAp(d) {
  const stats = d.radio_table_stats || [];
  const radios = (d.radio_table || [])
    .filter((r) => BANDS.includes(r.radio))
    .map((r) => {
      const s = stats.find((x) => x.radio === r.radio) || {};
      const cuTotal = num(s.cu_total);
      const cuSelf = (num(s.cu_self_rx) || 0) + (num(s.cu_self_tx) || 0);
      return {
        band: r.radio,
        channel: Number(s.channel || r.channel) || null,
        channel_setting: r.channel, // may be "auto"
        width: Number(r.ht) || null,
        tx_power_mode: r.tx_power_mode || 'auto',
        tx_power: num(s.tx_power ?? r.tx_power),
        min_rssi: r.min_rssi_enabled ? r.min_rssi : null,
        cu_total: cuTotal,
        cu_self: cuTotal === null ? null : cuSelf,
        num_sta: num(s.num_sta) ?? 0,
        satisfaction: num(s.satisfaction) >= 0 ? num(s.satisfaction) : null,
        tx_packets: num(s.tx_packets),
        tx_retries: num(s.tx_retries),
      };
    });
  return {
    id: d._id,
    mac: d.mac,
    name: d.name || d.mac,
    model: d.model,
    ip: d.ip,
    state: d.state,
    version: d.version,
    uptime: d.uptime,
    num_sta: d.num_sta ?? 0,
    radios,
  };
}

function num(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

export async function createUnifi() {
  if (config.mock) {
    const { MockUnifi } = await import('./mock-unifi.js');
    return new MockUnifi();
  }
  return new UnifiClient(config.unifi);
}

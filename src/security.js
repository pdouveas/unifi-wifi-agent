// Web security: host allowlist (DNS rebinding), password auth with lockout, same-origin checks on actions (CSRF),
// security headers (clickjacking, content policy).
import crypto from 'node:crypto';
import net from 'node:net';
import { config } from './config.js';
import { logEvent } from './db.js';

const ACTION_HEADER = 'x-wifi-agent';

/** Host header must be an IP, localhost, a LAN-style name, or listed in ALLOWED_HOSTS. Blocks DNS-rebinding attacks. */
export function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  let host = hostHeader.toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']')); // [ipv6]:port
  else host = host.replace(/:\d+$/, '');
  if (config.web.allowedHosts.includes(host)) return true;
  if (net.isIP(host)) return true;
  if (host === 'localhost') return true;
  if (!host.includes('.')) return true; // single-label LAN name, e.g. "diskstation"
  return /\.(local|lan|home|home\.arpa|internal|localdomain)$/.test(host);
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

function passwordMatches(given) {
  // compare fixed-length hashes so the comparison time doesn't reveal anything
  return crypto.timingSafeEqual(sha256(given), sha256(config.web.password));
}

const failures = new Map(); // ip -> {count, until}
const MAX_FAILURES = 10;
const LOCK_MS = 15 * 60_000;

function isLoopback(req) {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** Whether action endpoints (approve, apply, undo, analyze) may be used at all. */
export function actionsEnabled(req) {
  if (config.web.password) return true;
  // Without a password, only the simulated network may be controlled, and only from this computer
  return config.mock && isLoopback(req);
}

export function securityMiddleware() {
  return [
    // security headers
    (req, res, next) => {
      res.set({
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      next();
    },

    // host allowlist
    (req, res, next) => {
      if (req.path === '/healthz' || hostAllowed(req.headers.host)) return next();
      res.status(421).send('Unknown host name. Add it to ALLOWED_HOSTS in .env if this is your dashboard address.');
    },

    // password (HTTP basic auth, username "admin")
    (req, res, next) => {
      if (!config.web.password || req.path === '/healthz') return next();
      const ip = req.socket.remoteAddress || '?';
      const f = failures.get(ip);
      if (f && f.until > Date.now()) return res.status(429).send('Too many failed logins. Try again in 15 minutes.');

      const [type, value] = (req.headers.authorization || '').split(' ');
      if (type === 'Basic' && value) {
        const decoded = Buffer.from(value, 'base64').toString();
        const i = decoded.indexOf(':');
        const user = decoded.slice(0, i);
        const pass = decoded.slice(i + 1);
        if (i > 0 && user === 'admin' && passwordMatches(pass)) {
          failures.delete(ip);
          return next();
        }
        const count = (f?.count || 0) + 1;
        failures.set(ip, { count, until: count >= MAX_FAILURES ? Date.now() + LOCK_MS : 0 });
        if (count === MAX_FAILURES) logEvent('warn', `Dashboard login locked for 15 min after ${count} failed attempts from ${ip}`);
      }
      res.set('WWW-Authenticate', 'Basic realm="Wi-Fi Agent", charset="UTF-8"').status(401).send('Authentication required');
    },

    // same-origin checks for anything that changes state (CSRF)
    (req, res, next) => {
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
      // 1) A custom header can't be sent cross-site without CORS approval, which this server never gives.
      if (req.headers[ACTION_HEADER] !== '1') return res.status(403).json({ error: 'Missing dashboard header' });
      // 2) Browsers say where a request came from; refuse anything not from this dashboard.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin') return res.status(403).json({ error: 'Cross-site request refused' });
      const origin = req.headers.origin;
      if (origin) {
        let originHost;
        try { originHost = new URL(origin).host; } catch { originHost = null; }
        if (originHost !== req.headers.host) return res.status(403).json({ error: 'Cross-origin request refused' });
      }
      if (!actionsEnabled(req)) {
        return res.status(403).json({ error: 'Set WEB_PASSWORD in .env to enable approving and applying changes from the dashboard.' });
      }
      next();
    },
  ];
}

// REST API + static dashboard.
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, now, kvGet, logEvent } from './db.js';
import { config, describeConfigProblems, VERSION } from './config.js';
import { live, collectOnce } from './collector.js';
import { analyze, listProposals } from './analyzer/index.js';
import { aiEnabled } from './analyzer/ai.js';
import { decide, inMaintenanceWindow, nextWindowStart } from './executor.js';
import { notify } from './notify/index.js';
import { securityMiddleware, actionsEnabled } from './security.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function startServer(unifi) {
  const app = express();
  app.disable('x-powered-by');
  // First line of defence: limit how many requests one address can make, before any other work is done
  app.use(rateLimit({
    windowMs: 60_000,
    limit: config.web.rateLimitPerMinute,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: (req) => req.path === '/healthz', // Docker's health check
    message: { error: 'Too many requests. Please wait a minute and try again.' },
  }));
  app.use(securityMiddleware());
  app.use(express.json({ limit: '10kb' }));
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  app.get('/api/status', (req, res) => {
    const last = db.prepare('SELECT * FROM analyses ORDER BY id DESC LIMIT 1').get();
    const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM proposals GROUP BY status').all().map((r) => [r.status, r.n]));
    res.json({
      mock: config.mock,
      autonomy: config.agent.autonomy,
      ai: aiEnabled() ? config.anthropic.model : null,
      notify: notify.status(),
      controller: { url: config.mock ? 'mock' : config.unifi.url, error: live.error, updatedAt: live.updatedAt, channels: live.channels },
      maintenanceWindow: config.agent.maintenanceWindow,
      inWindow: inMaintenanceWindow(),
      nextWindow: nextWindowStart(),
      analyzeAt: config.agent.analyzeAt,
      lastAnalysis: last ? (() => {
        const raw = JSON.parse(last.raw || '{}');
        return { ts: last.ts, source: last.source, summary: last.summary, health: raw.health,
          created: raw.created || [], unchanged: raw.unchanged || [], dropped: raw.dropped || [] };
      })() : null,
      counts,
      actionsEnabled: actionsEnabled(req),
      serverTime: now(),
      version: VERSION,
      certFingerprint: unifi.certFingerprint || null,
      problems: describeConfigProblems(),
      lastCollect: kvGet('last_collect'),
    });
  });

  app.get('/api/aps', (req, res) => {
    res.json(live.aps.map((ap) => ({
      ...ap,
      radios: ap.radios.map(({ tx_packets, tx_retries, ...r }) => {
        const cl = live.clients.filter((c) => c.ap_mac === ap.mac && c.band === r.band);
        const sig = cl.map((c) => c.signal).filter((x) => x != null);
        return { ...r, clients: cl.length, avg_signal: sig.length ? Math.round(sig.reduce((a, b) => a + b, 0) / sig.length) : null };
      }),
    })));
  });

  app.get('/api/clients', (req, res) => res.json(live.clients));

  app.get('/api/metrics', (req, res) => {
    const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours) || 24));
    const since = now() - hours * 3600_000;
    const bucket = Math.max(60_000, Math.round((hours * 3600_000) / 240));
    const band = req.query.band || 'na';
    const ap = req.query.ap || 'all';
    const rows = ap === 'all'
      ? db.prepare(`SELECT (ts / ?) * ? AS t, AVG(cu_total) AS cu_total, AVG(interference) AS interference,
            SUM(num_sta) * 1.0 / COUNT(DISTINCT ts) AS num_sta, AVG(satisfaction) AS satisfaction, AVG(retry_pct) AS retry_pct,
            AVG(avg_rssi) AS avg_rssi, AVG(avg_rate) AS avg_rate
          FROM radio_samples WHERE band = ? AND ts >= ? GROUP BY t ORDER BY t`).all(bucket, bucket, band, since)
      : db.prepare(`SELECT (ts / ?) * ? AS t, AVG(cu_total) AS cu_total, AVG(interference) AS interference,
            AVG(num_sta) AS num_sta, AVG(satisfaction) AS satisfaction, AVG(retry_pct) AS retry_pct,
            AVG(avg_rssi) AS avg_rssi, AVG(avg_rate) AS avg_rate, MAX(channel) AS channel
          FROM radio_samples WHERE band = ? AND ap_mac = ? AND ts >= ? GROUP BY t ORDER BY t`).all(bucket, bucket, band, ap, since);
    const changes = db.prepare(`SELECT id, applied_at, title, status, ap_mac FROM proposals
        WHERE applied_at >= ? AND band = ? ${ap === 'all' ? '' : 'AND ap_mac = ?'} ORDER BY applied_at`)
      .all(...[since, band, ...(ap === 'all' ? [] : [ap])]);
    res.json({ bucket, rows, changes });
  });

  app.get('/api/neighbors', (req, res) => {
    res.json(db.prepare('SELECT * FROM neighbors WHERE last_seen > ? ORDER BY signal DESC').all(now() - 24 * 3600_000));
  });

  app.get('/api/proposals', (req, res) => res.json(listProposals(Number(req.query.limit) || 100)));

  app.post('/api/proposals/:id/:action', async (req, res) => {
    try {
      const p = await decide(unifi, Number(req.params.id), req.params.action, 'dashboard');
      res.json(p);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  let lastManual = 0;
  app.post('/api/analyze', async (req, res) => {
    const waitMs = lastManual + config.agent.manualAnalyzeMinutes * 60_000 - now();
    if (waitMs > 0) {
      return res.status(429).json({ error: `Please wait ${Math.ceil(waitMs / 60_000)} more minute(s) before analyzing again.` });
    }
    lastManual = now();
    try {
      res.json(await analyze('manual'));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Restart the controller session and the Discord bot, then read the controller once
  let lastReconnect = 0;
  app.post('/api/reconnect', async (req, res) => {
    if (now() - lastReconnect < 10_000) return res.status(429).json({ error: 'Reconnect is already running, try again in a few seconds.' });
    lastReconnect = now();
    try {
      logEvent('info', 'Reconnecting to the controller and Discord (requested from the dashboard)');
      await unifi.reconnect();
      await collectOnce(unifi);
      const discord = await notify.reconnect();
      res.json({ controller: live.error ? `error: ${live.error}` : 'connected', discord });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/analyses', (req, res) => {
    res.json(db.prepare('SELECT id, ts, source, summary, raw FROM analyses ORDER BY id DESC LIMIT ?')
      .all(Number(req.query.limit) || 10)
      .map((a) => {
        const raw = JSON.parse(a.raw || '{}');
        return { id: a.id, ts: a.ts, source: a.source, summary: a.summary, health: raw.health, dropped: raw.dropped || [], trigger: raw.trigger };
      }));
  });

  app.get('/api/events', (req, res) => {
    res.json(db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(Math.min(500, Number(req.query.limit) || 100)));
  });

  app.get('/vendor/chart.umd.min.js', (req, res) =>
    res.sendFile(path.join(here, '..', 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js')));
  app.use(express.static(path.join(here, '..', 'public')));

  app.listen(config.web.port, () => console.log(`[web] dashboard on http://0.0.0.0:${config.web.port}`));
  return app;
}

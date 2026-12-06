// Central configuration, read from environment variables (.env in Docker).

import fs from 'node:fs';

const env = process.env;

function bool(v, def = false) {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}
function num(v, def) {
  const n = Number(v);
  return v === undefined || v === '' || Number.isNaN(n) ? def : n;
}
function safeHost(u) {
  try { return new URL(u).hostname; } catch { return ''; }
}
function list(v) {
  return (v || '').split(',').map((s) => s.trim()).filter(Boolean);
}

const mock = process.argv.includes('--mock') || bool(env.MOCK_MODE);
export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const config = {
  mock,

  unifi: {
    url: (env.UNIFI_URL || '').replace(/\/$/, ''),
    username: env.UNIFI_USERNAME || '',
    password: env.UNIFI_PASSWORD || '',
    site: env.UNIFI_SITE || 'default',
    verifyTls: bool(env.UNIFI_VERIFY_TLS, false),
    // SHA-256 fingerprint of the controller's certificate. Empty = learn it on first connect, then insist on it.
    certFingerprint: (env.UNIFI_CERT_FINGERPRINT || '').toUpperCase().replace(/[^0-9A-F]/g, '').replace(/(..)(?!$)/g, '$1:'),
  },

  anthropic: {
    apiKey: env.ANTHROPIC_API_KEY || '',
    model: env.AI_MODEL || 'claude-opus-5-5',
    effort: env.AI_EFFORT || 'high',
  },

  discord: {
    token: env.DISCORD_BOT_TOKEN || '',
    channelId: env.DISCORD_CHANNEL_ID || '',
    // Only these Discord user IDs may press the buttons. Empty = buttons are disabled.
    allowedUserIds: list(env.DISCORD_ALLOWED_USER_IDS),
  },

  web: {
    port: num(env.WEB_PORT, 8088),
    // Dashboard password (user "admin"). Without it the dashboard is view-only.
    password: env.WEB_PASSWORD || '',
    publicUrl: env.PUBLIC_URL || '',
    // Maximum requests per minute from one address (protects against floods). Normal use is about 15 per minute.
    rateLimitPerMinute: num(env.RATE_LIMIT_PER_MINUTE, 300),
    // Extra host names (with dots) you use to open the dashboard, e.g. "nas.example.com"
    allowedHosts: [...list(env.ALLOWED_HOSTS), ...(env.PUBLIC_URL ? [safeHost(env.PUBLIC_URL)] : [])].map((h) => h.toLowerCase()).filter(Boolean),
  },

  agent: {
    // approve = proposals need your OK; auto = applied in window automatically; monitor = never change anything
    autonomy: (env.AUTONOMY || 'approve').toLowerCase(),
    pollSeconds: num(env.POLL_SECONDS, mock ? 10 : 60),
    // Times of day (24h, local TZ) when the analyzer runs, e.g. "21:00" or "09:00,21:00"
    analyzeAt: list(env.ANALYZE_AT || '21:00'),
    lookbackHours: num(env.LOOKBACK_HOURS, 24),
    maintenanceWindow: env.MAINTENANCE_WINDOW || '03:00-05:00',
    maxChangesPerWindow: num(env.MAX_CHANGES_PER_WINDOW, 2),
    cooldownHours: num(env.COOLDOWN_HOURS, 48),
    // Smart-device mode: 2.4 GHz serves smart-home devices (sensors, plugs, cameras) → stability before speed
    smartDeviceMode2g: bool(env.SMART_DEVICE_MODE_2G, true),
    cooldownHours2g: num(env.COOLDOWN_HOURS_2G, 336), // 14 days between 2.4 GHz changes
    problemDays2g: num(env.PROBLEM_DAYS_2G, 3), // a 2.4 GHz channel change needs a problem on this many of the last 7 days
    // No ping-pong: don't return to a channel left within this many days, and leave a channel alone this long
    // after a change that made no measurable difference
    settleDays: num(env.SETTLE_DAYS, 14),
    proposalExpiryHours: num(env.PROPOSAL_EXPIRY_HOURS, 72),
    verifyHours: num(env.VERIFY_HOURS, 24),
    allowDfs: bool(env.ALLOW_DFS, false),
    maxWidth5g: num(env.MAX_WIDTH_5G, 80),
    retentionDays: num(env.RETENTION_DAYS, 30),
    // Minimum minutes between manual "Analyze now" runs (each run with Claude costs money)
    manualAnalyzeMinutes: num(env.MANUAL_ANALYZE_MINUTES, mock ? 0 : 10),
    // Radios the agent must never touch, e.g. "aa:bb:cc:dd:ee:ff:na"
    excludeRadios: list(env.EXCLUDE_RADIOS).map((s) => s.toLowerCase()),
  },

  dataDir: env.DATA_DIR || (mock ? './data-mock' : './data'),
};

export function describeConfigProblems() {
  const p = [];
  if (!config.mock) {
    if (!config.unifi.url) p.push('UNIFI_URL is not set (e.g. https://192.168.1.2:8443)');
    if (!config.unifi.username || !config.unifi.password) p.push('UNIFI_USERNAME / UNIFI_PASSWORD are not set');
  }
  if (!config.anthropic.apiKey) p.push('ANTHROPIC_API_KEY not set: running in rules-only mode');
  if (!config.discord.token || !config.discord.channelId) p.push('DISCORD_BOT_TOKEN / DISCORD_CHANNEL_ID not set: Discord disabled');
  else if (!config.discord.allowedUserIds.length) p.push('DISCORD_ALLOWED_USER_IDS is empty: Discord buttons are disabled until you add your Discord user ID');
  if (!config.web.password) p.push(config.mock
    ? 'WEB_PASSWORD not set: actions only work from this computer (mock mode)'
    : 'WEB_PASSWORD not set: the dashboard is view-only. Set it in .env to approve changes from the dashboard');
  if (!['approve', 'auto', 'monitor'].includes(config.agent.autonomy)) p.push(`AUTONOMY "${config.agent.autonomy}" invalid, using "approve"`);
  return p;
}
if (!['approve', 'auto', 'monitor'].includes(config.agent.autonomy)) config.agent.autonomy = 'approve';

// Entry point: wires collector, analyzer schedule, executor, Discord and web dashboard together.
import { config, describeConfigProblems, VERSION } from './config.js';
import { logEvent, kvGet, kvSet, pruneOldData } from './db.js';
import { createUnifi } from './unifi.js';
import { startCollector } from './collector.js';
import { analyze, expireOldProposals } from './analyzer/index.js';
import { startExecutor, decide } from './executor.js';
import { startServer } from './server.js';
import { notify } from './notify/index.js';

const unifi = await createUnifi();

for (const p of describeConfigProblems()) console.warn('[config]', p);
logEvent('info', `Agent v${VERSION} starting (${config.mock ? 'MOCK controller' : config.unifi.url}, autonomy=${config.agent.autonomy})`);

await notify.init({ onDecision: (id, action, who) => decide(unifi, id, action, who) });
startCollector(unifi);
startExecutor(unifi);
startServer(unifi);

// Scheduler: run the analyzer at the configured times of day; housekeeping hourly.
setInterval(async () => {
  const d = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const today = d.toDateString();
  if (config.agent.analyzeAt.includes(hhmm) && kvGet('last_scheduled_analysis') !== `${today} ${hhmm}`) {
    kvSet('last_scheduled_analysis', `${today} ${hhmm}`);
    analyze('schedule').catch((e) => logEvent('error', `Analysis failed: ${e.message}`));
  }
  if (d.getMinutes() === 7) {
    pruneOldData();
    expireOldProposals();
  }
}, 30_000);

if (config.mock) {
  // In mock mode, run a first analysis once some data exists so the dashboard has something to show.
  setTimeout(() => analyze('manual').catch((e) => logEvent('error', e.message)), 15_000);
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

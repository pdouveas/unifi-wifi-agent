// Notification fan-out. Discord is the only channel for now; failures never break the agent.
import { DiscordNotifier } from './discord.js';
import { config } from '../config.js';

let discord = null;

async function safe(fn) {
  try {
    await fn();
  } catch (err) {
    console.error('[notify]', err.message);
  }
}

export const notify = {
  async init({ onDecision }) {
    if (config.discord.token && config.discord.channelId) {
      discord = new DiscordNotifier({ ...config.discord, onDecision });
      await safe(() => discord.start());
    }
  },
  /** Restart the Discord bot connection. Returns its new status. */
  async reconnect() {
    if (!discord) return 'disabled';
    await safe(() => discord.restart());
    // give the bot a moment to come online
    for (let i = 0; i < 20 && discord.status() === 'connecting'; i++) await new Promise((r) => setTimeout(r, 250));
    return discord.status();
  },
  status() {
    return { discord: discord ? discord.status() : 'disabled' };
  },
  alert: (text) => safe(() => discord?.send(text)),
  analysis: (a) => safe(() => discord?.analysis(a)),
  proposal: (p) => safe(() => discord?.proposal(p)),
  proposalUpdated: (p) => safe(() => discord?.proposalUpdated(p)),
};

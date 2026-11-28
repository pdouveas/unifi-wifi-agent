// Discord bot: posts proposals with Approve / Reject / Apply now buttons and keeps the message up to date.
// The bot connects outbound to Discord, so nothing needs to be exposed on the NAS.
import {
  Client, GatewayIntentBits, Events, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
} from 'discord.js';
import { updateProposal } from '../db.js';
import { config } from '../config.js';
import { BAND_LABEL } from '../analyzer/channels.js';

const STATUS_STYLE = {
  pending: { color: 0xf5a623, label: '⏳ Waiting for your decision' },
  approved: { color: 0x3b82f6, label: '👍 Approved — will apply in the maintenance window' },
  applying: { color: 0x3b82f6, label: '🔧 Applying…' },
  verifying: { color: 0x8b5cf6, label: '🔬 Applied — measuring results' },
  kept: { color: 0x22c55e, label: '✅ Applied and kept' },
  rolled_back: { color: 0xef4444, label: '↩️ Rolled back' },
  rejected: { color: 0x6b7280, label: '❌ Rejected' },
  expired: { color: 0x6b7280, label: '⌛ Expired' },
  superseded: { color: 0x6b7280, label: '🔁 Replaced by a newer proposal' },
  failed: { color: 0xef4444, label: '⚠️ Failed to apply' },
};

export class DiscordNotifier {
  constructor({ token, channelId, allowedUserIds, onDecision }) {
    this.token = token;
    this.channelId = channelId;
    this.allowed = allowedUserIds;
    this.onDecision = onDecision;
    this.client = null;
    this.channel = null;
    this.ready = false;
    this.lastError = null;
  }

  status() {
    if (this.ready) return `connected as ${this.client.user?.tag}`;
    return this.lastError ? `error: ${this.lastError}` : 'connecting';
  }

  async start() {
    // allowedMentions: never ping anyone, whatever text ends up in a message
    const client = new Client({ intents: [GatewayIntentBits.Guilds], allowedMentions: { parse: [] } });
    this.client = client;
    this.ready = false;
    this.lastError = null;
    client.once(Events.ClientReady, async () => {
      try {
        this.channel = await client.channels.fetch(this.channelId);
        this.ready = true;
        console.log(`[discord] connected as ${client.user.tag}`);
      } catch (err) {
        this.lastError = `bot is online but can't open the channel (check DISCORD_CHANNEL_ID and that the bot was added to the channel): ${err.message}`;
      }
    });
    client.on(Events.InteractionCreate, (i) => this.onInteraction(i).catch((e) => console.error('[discord]', e)));
    client.on(Events.Error, (e) => { this.lastError = e.message; console.error('[discord]', e.message); });
    try {
      await client.login(this.token);
    } catch (err) {
      this.lastError = /token/i.test(err.message) ? 'invalid bot token (check DISCORD_BOT_TOKEN)' : err.message;
      throw err;
    }
  }

  /** Disconnect and log in again (dashboard "Reconnect"). */
  async restart() {
    const old = this.client;
    this.ready = false;
    this.channel = null;
    if (old) await old.destroy().catch(() => {});
    await this.start();
  }

  async onInteraction(i) {
    if (!i.isButton()) return;
    const [action, idStr] = i.customId.split(':');
    const id = Number(idStr);
    if (!['approve', 'reject', 'apply_now', 'rollback'].includes(action) || !id) return;
    if (!this.allowed.length) {
      await i.reply({ content: 'Buttons are disabled: add your Discord user ID to DISCORD_ALLOWED_USER_IDS in .env.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (!this.allowed.includes(i.user.id)) {
      console.warn(`[discord] button press refused for user ${i.user.id}`);
      await i.reply({ content: 'You are not allowed to approve Wi-Fi changes.', flags: MessageFlags.Ephemeral });
      return;
    }
    // only accept clicks in the configured channel
    if (i.channelId !== this.channelId) return;
    await i.deferUpdate();
    try {
      await this.onDecision(id, action, `discord:${i.user.username}`);
    } catch (err) {
      await i.followUp({ content: `⚠️ ${err.message}`, flags: MessageFlags.Ephemeral });
    }
  }

  async send(content) {
    if (!this.ready) return;
    await this.channel.send({ content: content.slice(0, 1900) });
  }

  async analysis({ summary, health, source, created, unchanged = [], dropped }) {
    if (!this.ready) return;
    const healthIcon = { good: '🟢', fair: '🟡', poor: '🔴' }[health] || '📊';
    const embed = new EmbedBuilder()
      .setTitle(`${healthIcon} Wi-Fi analysis${health ? ` — ${health}` : ''}`)
      .setDescription(summary.slice(0, 4000))
      .setColor(0x0ea5e9)
      .setFooter({ text: `${source === 'ai' ? 'Claude' : 'Rule engine'} · ${created.length} new · ${unchanged.length} still waiting · ${dropped.length} blocked` })
      .setTimestamp(new Date());
    if (unchanged.length) {
      embed.addFields({ name: '⏳ Still waiting for your decision', value: unchanged.map((u) => `#${u.id} ${u.title}`).join('\n').slice(0, 1024) });
    }
    if (dropped.length) {
      embed.addFields({ name: '🛡️ Blocked by safety rules', value: dropped.map((d) => `• ${d.title}\n  ↳ ${d.problem}`).join('\n').slice(0, 1024) });
    }
    if (config.web.publicUrl) embed.setURL(config.web.publicUrl);
    await this.channel.send({ embeds: [embed] });
  }

  buildMessage(p) {
    const st = STATUS_STYLE[p.status] || { color: 0x999999, label: p.status };
    const embed = new EmbedBuilder()
      .setTitle(`📡 #${p.id} ${p.ap_name} · ${BAND_LABEL[p.band]}`)
      .setColor(st.color)
      .addFields(
        { name: 'Change', value: p.title.split(': ').slice(1).join(': ') || p.title },
        { name: 'Why', value: (p.reason || '—').slice(0, 1024) },
      )
      .setTimestamp(new Date(p.created_at));
    if (p.expected) embed.addFields({ name: 'Expected', value: p.expected.slice(0, 1024) });
    let statusText = st.label;
    if (p.status === 'pending' && config.agent.autonomy === 'approve') statusText += `\nApproved changes apply between ${config.agent.maintenanceWindow}.`;
    if (p.decided_by) statusText += `\nBy: ${p.decided_by.replace('discord:', '@')}`;
    if (p.result?.better?.length) statusText += `\nImproved: ${p.result.better.join(', ')}`;
    if (p.result?.worse?.length) statusText += `\nWorse: ${p.result.worse.join(', ')}`;
    if (p.result?.error) statusText += `\nError: ${p.result.error}`;
    embed.addFields({ name: 'Status', value: statusText.slice(0, 1024) });
    embed.setFooter({ text: `${p.source === 'ai' ? 'Claude' : 'Rule engine'} · confidence ${p.confidence || '?'}` });
    if (config.web.publicUrl) embed.setURL(config.web.publicUrl);

    const components = [];
    if (p.status === 'pending') {
      components.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`approve:${p.id}`).setLabel('Approve').setEmoji('✅').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`reject:${p.id}`).setLabel('Reject').setEmoji('❌').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`apply_now:${p.id}`).setLabel('Apply now').setEmoji('⚡').setStyle(ButtonStyle.Secondary),
      ));
    } else if (p.status === 'approved' && !p.apply_now) {
      components.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`apply_now:${p.id}`).setLabel('Apply now').setEmoji('⚡').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`reject:${p.id}`).setLabel('Cancel').setEmoji('✖️').setStyle(ButtonStyle.Danger),
      ));
    } else if (['verifying', 'kept'].includes(p.status)) {
      components.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`rollback:${p.id}`).setLabel('Undo').setEmoji('↩️').setStyle(ButtonStyle.Secondary),
      ));
    }
    return { embeds: [embed], components };
  }

  async proposal(p) {
    if (!this.ready) return;
    const msg = await this.channel.send(this.buildMessage(p));
    updateProposal(p.id, { discord_msg: msg.id });
  }

  async proposalUpdated(p) {
    if (!this.ready || !p?.discord_msg) return;
    const msg = await this.channel.messages.fetch(p.discord_msg).catch(() => null);
    if (msg) await msg.edit(this.buildMessage(p));
  }
}

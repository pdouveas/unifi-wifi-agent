# UniFi Wi-Fi Agent

A container for your NAS that watches your UniFi access points and tunes their radios (channel, channel width,
transmit power) for the best speed and stability. It shows everything on a web dashboard and asks for your approval
on Discord before changing anything.

```
UniFi controller ──(API)──► collector ──► SQLite history ──► analyzer (rules + Claude)
                                                                     │ proposals
                     Discord buttons / dashboard ◄─── you approve ◄──┘
                                   │
                                   ▼
                 executor: applies in the maintenance window → measures → keeps or rolls back
```

## What it does

- **Every 60 s** it reads every AP radio: channel, width, power, how busy the channel is (and how much of that is
  neighbours), clients, satisfaction, retries, client signal and link speed. Every 10 min it also records
  neighbouring networks.
- **Once a day** (default 21:00) it analyzes the last 24 h. A rule engine scores every channel against neighbours and
  your own APs, then Claude reviews the data, adjusts or drops the rule engine's ideas, and writes plain-language
  reasons.
- **Safety rules** check every proposal: only legal channels for your country, no DFS unless you allow it, 2.4 GHz
  only on 20 MHz, never moving an AP onto more of your own APs, a 48 h cooldown per radio, and never repeating a
  change you rejected or that was rolled back.
- **You decide** on Discord or the dashboard: **Approve** (applied in the 03:00–05:00 window), **Reject**, or
  **Apply now**.
- **After a change** it waits 12 h, then compares satisfaction, retries, interference and client speed with the same
  hours of the day before. If things got worse, it **rolls back automatically** and tells you. **Undo** is always
  available.

## 1. Prepare the UniFi controller

1. **Create a local admin for the agent**: UniFi Network → Settings → Admins & Users → Create New.
   - Choose **Restrict to local access only**, set a username (e.g. `wifi-agent`) and a strong password.
   - Role: one that can **manage devices** (Site Admin / Full Management). A read-only role can monitor but cannot
     apply changes.
2. **Turn off UniFi's own automatic channel optimization** (called *Nightly Channel Optimization* or *Channel AI*,
   under Settings → WiFi / Radio Manager). Otherwise UniFi and the agent will keep undoing each other's changes.
3. Optional: in the AP radio settings, set the channel to a fixed value instead of *Auto*. The agent will set fixed
   channels when it applies a change anyway.

## 2. Get a Claude API key (optional but recommended)

Create a key at <https://console.anthropic.com> → API Keys. One analysis a day costs roughly **$0.05–0.10**, about
$2–3 a month. Without a key, the agent runs with the rule engine only.

## 3. Create the Discord bot

1. Go to <https://discord.com/developers/applications> → **New Application** (e.g. "Wi-Fi Agent").
2. **Bot** tab → **Reset Token** → copy it: this is `DISCORD_BOT_TOKEN`. No privileged intents are needed.
3. **OAuth2 → URL Generator**: scope **bot**; permissions **View Channels, Send Messages, Embed Links,
   Read Message History**. Open the generated URL and add the bot to your server.
4. In Discord: User Settings → Advanced → turn on **Developer Mode**.
   - Right-click the channel for notifications → **Copy Channel ID**: this is `DISCORD_CHANNEL_ID`.
   - Right-click your own name → **Copy User ID**: put it in `DISCORD_ALLOWED_USER_IDS`. This is **required**: the
     buttons stay disabled until at least one user ID is set, and only those users can press them.
5. Use a **private channel** that only you (and the bot) can see.

The bot connects *out* to Discord, so you don't need to open any ports.

## 4. Install on the Synology NAS (DSM portal only)

Everything below is done in the DSM web portal; no command line is needed.

**Install**

1. **Package Center**: install **Container Manager** and **Text Editor** (to edit `.env`).
2. **File Station** → shared folder `docker` → create a folder `unifi-wifi-agent` → upload the project zip into it →
   right-click → **Extract → Extract here**. Then delete the zip.
3. **`.env`**: right-click `.env` → **Open with Text Editor**, fill in the settings, and save. The important ones are
   `TZ`, `UNIFI_USERNAME`, `UNIFI_PASSWORD`, `ANTHROPIC_API_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`,
   `DISCORD_ALLOWED_USER_IDS` and `WEB_PASSWORD`. Without `WEB_PASSWORD` the dashboard is view-only.
4. **Container Manager → Project → Create**
   - Project name: `unifi-wifi-agent`
   - Path: `/docker/unifi-wifi-agent`
   - Source: **Use existing docker-compose.yml**
   - **Next** → skip the web portal page → **Done**. The first build downloads Node.js and takes a few minutes.
5. Open the dashboard at `http://<nas-ip>:8088` (user `admin`, password = `WEB_PASSWORD`). The version number is
   shown next to the title.
6. **Protect `.env`**: File Station → right-click `.env` → **Properties → Permission** → remove every entry except
   administrators.

**Logs:** Container Manager → **Container** → `unifi-wifi-agent` → **Log**, or the *Activity log* at the bottom of
the dashboard.

**Updating** (update zips never contain `.env`, so your settings are kept)

1. File Station: upload the update zip into `/docker/unifi-wifi-agent` → right-click → **Extract → Extract here** →
   choose **overwrite**. Delete the zip.
2. Container Manager → **Project** → `unifi-wifi-agent` → **Stop** → **Action → Clean** → **Build**.
   *Clean* removes the old container so *Build* really starts from the new files.
3. Check the version next to the dashboard title (and in the first log line, `Agent vX.Y.Z starting`). If it still
   shows the old version, the files were extracted into a different folder than the project's path.

**After changing `.env`:** Project → **Stop** → **Build**. A plain *Restart* keeps the old settings.

**Connection problems:** the dashboard's **↻ Reconnect** button restarts the connections to the controller and
Discord without restarting the container.

Your history lives in the Docker volume `wifi-agent-data` and is kept across updates. *Clean* doesn't delete it.

## 5. The first days

- The agent needs some history before its advice is worth much. Let it collect data for **a day or two** before you
  approve changes. Press **Analyze now** on the dashboard whenever you want a fresh assessment.
- Start with `AUTONOMY=approve` (the default). Once you trust it, `AUTONOMY=auto` lets it apply changes in the
  maintenance window by itself (it still notifies you and still rolls back automatically).
  `AUTONOMY=monitor` only watches and never changes anything.

## Settings

All settings are in `.env`; see `.env.example` for descriptions. The most useful ones:

| Setting | Default | Meaning |
|---|---|---|
| `AUTONOMY` | `approve` | `approve` / `auto` / `monitor` |
| `ANALYZE_AT` | `21:00` | When to analyze, e.g. `09:00,21:00` |
| `MAINTENANCE_WINDOW` | `03:00-05:00` | When approved changes are applied |
| `MAX_CHANGES_PER_WINDOW` | `2` | Changes per night, at most |
| `VERIFY_HOURS` | `12` | How long to measure before keeping or rolling back |
| `COOLDOWN_HOURS` | `48` | Don't touch the same radio again for this long |
| `ALLOW_DFS` | `false` | Allow 5 GHz DFS channels 52–144 (more clean channels, but radar can force sudden channel changes) |
| `MAX_WIDTH_5G` | `80` | Widest 5 GHz channel allowed. 160 needs DFS channels and is rarely clean, so 80 is usually the fastest in practice |
| `EXCLUDE_RADIOS` | – | Radios to never touch, e.g. `70:a7:41:aa:bb:cc:ng` |

## Security

**Built in**

- **Dashboard password** (`WEB_PASSWORD`, user `admin`). Without it, the dashboard is view-only. 10 wrong
  passwords lock that address out for 15 minutes.
- **Cross-site protection:** approve/apply/undo/analyze only accept requests made by the dashboard page itself, so
  another website you visit can't trigger them. Requests that use an unknown host name are refused (stops DNS
  rebinding). The page can't be embedded in other sites (stops clickjacking).
- **Discord:** only the user IDs in `DISCORD_ALLOWED_USER_IDS` can press buttons, only in the configured channel. The
  bot never @-mentions anyone.
- **Controller certificate pinning:** the agent refuses any certificate other than your controller's before sending
  the password. See `UNIFI_CERT_FINGERPRINT`.
- **Untrusted network names:** neighbours choose their Wi-Fi names, so names are cleaned and shortened, Claude is told
  to treat them as labels only, and links/mentions are stripped from Claude's explanations. Even a successful trick
  could only produce a *suggestion* that passes the safety rules, and it still needs your approval.
- **Limited blast radius:** the agent only ever changes channel, width and transmit power, and every change can be
  undone.
- **Container:** runs as an unprivileged user, read-only filesystem, all Linux capabilities dropped,
  `no-new-privileges`, memory limit.
- **Cost:** manual analyses are limited to one per 10 minutes.

**Your part**

- **Never port-forward 8088** to the internet. For remote access, use a VPN (Synology VPN Server, Tailscale,
  WireGuard), or Synology's reverse proxy with HTTPS. The dashboard itself uses plain HTTP, which is fine on a home
  LAN.
- Synology **firewall**: allow port 8088 only from your LAN.
- Use a **dedicated local-only** UniFi account for the agent, never your main admin account.
- Set a **monthly spend limit** for the API key in the Anthropic Console.
- If the bot token, API key or a password ever leaks, reset it at the source and update `.env`.

## Try it without touching your network

```bash
npm install
```

```bash
npm run mock
```

Then open <http://localhost:8088>. Mock mode simulates three U6+ APs with noisy neighbours. Approving and applying
changes there only affects the simulation, and its data is kept separately in `./data-mock`. Without a
`WEB_PASSWORD`, mock mode allows actions only from the same computer.

## Troubleshooting

| Problem | What to check |
|---|---|
| *No answer from … (timeout)* / *fetch failed*, but the controller opens fine in your browser | The agent's container can't reach the controller through the NAS. Most often the **Synology firewall** blocks Docker's internal network: Control Panel → Security → Firewall → Edit Rules → **Create**: Ports *All*, Source IP *Specific IP → Subnet* `172.16.0.0` / `255.240.0.0`, Action **Allow**. Move it **above** any Deny rule and save. |
| *Cannot reach … (host unreachable)* and the controller container has **its own IP** (macvlan) | Docker doesn't let other containers on the same NAS reach a macvlan container. Put the agent on the same macvlan network with its own free IP, or give the controller a normal port mapping on the NAS's IP. |
| *UniFi login failed (HTTP 400/401)* | Username/password; the account must be a **local** admin, not a Ubiquiti cloud account. |
| *Changes fail with HTTP 403* | The agent's account role is read-only. Give it device management rights. |
| Discord shows "connecting" | Bot token, channel ID, and that the bot was invited with the permissions above. |
| Buttons say "not allowed" | Your Discord user ID isn't in `DISCORD_ALLOWED_USER_IDS`. |
| UniFi keeps changing channels back | Turn off Nightly Channel Optimization / Channel AI on the controller. |
| Times are off by hours | Set `TZ` in `.env` (e.g. `Europe/Berlin`), then Project → Stop → Build. |
| *Controller certificate changed!* | If you renewed or replaced the controller's certificate, put the new fingerprint from the message in `UNIFI_CERT_FINGERPRINT`. If you didn't, someone on your network may be impersonating the controller. |
| Dashboard says *Unknown host name* | You opened it with a domain name: add that name to `ALLOWED_HOSTS`. |
| Buttons are missing on the dashboard | `WEB_PASSWORD` isn't set (view-only mode). |
| Discord says *Buttons are disabled* | Add your Discord user ID to `DISCORD_ALLOWED_USER_IDS`. |

## Files

```
src/index.js            entry point and scheduler
src/unifi.js            UniFi API client (classic :8443 and UniFi OS)
src/mock-unifi.js       simulated controller for testing
src/collector.js        polling and metric storage
src/analyzer/rules.js   rule engine and channel scoring
src/analyzer/ai.js      Claude review (structured JSON output)
src/analyzer/index.js   snapshot, safety rules, proposals
src/analyzer/channels.js Wi-Fi channel math
src/executor.js         apply, verify, roll back, approvals
src/notify/discord.js   Discord bot with buttons
src/security.js         dashboard login, cross-site and host checks, security headers
src/sanitize.js         cleaning of untrusted text
src/server.js           REST API for the dashboard
public/                 dashboard (HTML/CSS/JS, Chart.js)
```

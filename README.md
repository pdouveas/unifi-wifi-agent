# UniFi Wi-Fi Agent

A self-hosted agent that watches your UniFi access points around the clock, works out which radio settings
would give your devices the best speed and stability, and changes them **only after you approve**, with
automatic verification and rollback.

It runs as a small Docker container (made for Synology NAS, works on any Docker host), talks to your own
**UniFi Network Application**, uses **Claude** (Anthropic's AI) to reason about the data, and gives you a
**web dashboard** plus **Discord notifications with Approve / Reject buttons**.

```mermaid
flowchart LR
  C[UniFi controller] -- every 60 s --> COL[Collector]
  COL --> DB[(SQLite history)]
  DB --> RE[Rule engine]
  RE --> AI[Claude review]
  AI --> G[Safety rules]
  G --> P[Proposals]
  P --> D[Discord buttons]
  P --> W[Web dashboard]
  D -- approve --> EX[Executor]
  W -- approve --> EX
  EX -- 03:00-05:00 --> C
  EX --> V[Verify after 24 h]
  V -- worse --> RB[Automatic rollback]
```

---

## Contents

- [What it does, in short](#what-it-does-in-short)
- [What it tunes, and what it never touches](#what-it-tunes-and-what-it-never-touches)
- [How it works](#how-it-works)
  - [1. Monitoring](#1-monitoring)
  - [2. Analysis: rule engine](#2-analysis-rule-engine)
  - [3. Analysis: Claude review](#3-analysis-claude-review)
  - [4. Safety rules](#4-safety-rules)
  - [5. Proposals and your decision](#5-proposals-and-your-decision)
  - [6. Applying changes](#6-applying-changes)
  - [7. Verification and automatic rollback](#7-verification-and-automatic-rollback)
  - [Smart-device mode for 2.4 GHz](#smart-device-mode-for-24-ghz)
  - [No ping-pong](#no-ping-pong)
  - [One change per AP at a time](#one-change-per-ap-at-a-time)
- [Discord](#discord)
- [Web dashboard](#web-dashboard)
- [Requirements](#requirements)
- [Setup](#setup)
- [Using it for your own network (checklist)](#using-it-for-your-own-network-checklist)
- [Settings reference](#settings-reference)
- [Security](#security)
- [Costs](#costs)
- [Try it without a real network](#try-it-without-a-real-network)
- [Development and tests](#development-and-tests)
- [Releasing a new version](#releasing-a-new-version)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [REST API](#rest-api)
- [Project structure](#project-structure)

---

## What it does, in short

| | |
|---|---|
| **Watches** | Every access point radio, every minute: channel, width, transmit power, how busy the air is (and how much of that is neighbours), clients, satisfaction, retries, client signal and link speed. Neighbouring networks every 10 minutes. |
| **Thinks** | Once a day (and whenever you press *Analyze now*): a rule engine scores every possible channel against your neighbours and your other APs, then Claude reviews the last 24 h of data and writes a plan in plain language. |
| **Protects** | Every suggestion must pass a set of safety rules: legal channels only, no DFS unless allowed, no new overlap between your own APs, cooldowns, never repeating a change you rejected. |
| **Asks** | Suggestions arrive on Discord and the dashboard with the exact numbers behind them. You press **Approve**, **Reject** or **Apply now**. |
| **Acts carefully** | Approved changes are applied in a night-time maintenance window, at most a few per night. |
| **Checks itself** | A day later it compares client experience before and after, against the network's own day-to-day swing. If things got worse it **rolls the change back automatically** and tells you. You can always press **Undo**. |

---

## What it tunes, and what it never touches

**It can change, per AP radio:**

| Setting | Bands | Notes |
|---|---|---|
| Channel | 2.4 GHz, 5 GHz | 2.4 GHz: only 1, 6 or 11. 5 GHz: the channels your controller allows; DFS channels only if you enable them. |
| Channel width | 2.4 GHz, 5 GHz | 2.4 GHz is always kept at 20 MHz. 5 GHz: 20/40/80 MHz (160 MHz only if you raise the limit). |
| Transmit power | 2.4 GHz, 5 GHz | Low / Medium / High / Auto. |

**It never touches:** Wi-Fi names or passwords, security settings, VLANs, firewall rules, band steering,
minimum RSSI, roaming settings, firmware, clients, or anything on other UniFi devices. 6 GHz radios are shown
on the dashboard but are not tuned.

---

## How it works

### 1. Monitoring

Every `POLL_SECONDS` (default 60 s) the collector reads from the controller:

| Metric | Source | Meaning |
|---|---|---|
| Channel, width, power mode, power (dBm) | AP radio settings and stats | Current configuration |
| Channel busy % (`cu_total`) | AP radio stats | How much of the time the air on this channel is in use, by anyone |
| Self vs. others | `cu_self_rx` + `cu_self_tx` | How much of that is this AP's own traffic; the rest is **interference** from neighbours or other APs |
| Clients | Client list | Wireless clients on each radio |
| Satisfaction | AP radio stats | UniFi's 0–100 client experience score |
| Retries % | Change in transmit/retry counters between polls | Share of frames that had to be resent (a strong sign of interference or weak signal) |
| Average client signal (dBm) | Client list | How well clients hear the AP |
| Average link speed (Mbps) | Client list | Negotiated client speed |

Every 10 minutes it also records **neighbouring networks** seen by your APs (name, channel, width, signal),
leaving out your own APs. It sends a Discord alert when an AP goes offline or comes back, and when the
controller can't be reached.

History is stored in SQLite: metrics for `RETENTION_DAYS` (default 30), the activity log for 90 days.

### 2. Analysis: rule engine

At the times in `ANALYZE_AT` (default 21:00) the agent looks at the last `LOOKBACK_HOURS` (default 24 h).
Radios with the most clients are handled first, so they get first pick of clean channels.

**Channel scoring.** For each radio and each allowed channel it calculates an interference score (lower is better):

- every neighbouring network whose channel *overlaps* the candidate adds `signal + 92` (so a neighbour at −52 dBm
  adds 40, one at −92 dBm or weaker adds nothing). Overlap is computed from real frequency ranges, including
  40/80/160 MHz channel bonding;
- each of **your own** APs on an overlapping channel adds a penalty of 30.

**When it suggests something:**

| Situation | Suggestion |
|---|---|
| The radio is **congested** (interference ≥ 25 %, or channel busy ≥ 55 %, or retries ≥ 15 %) and another channel scores at least 10 points better and at most 60 % of the current score | Move to the better channel |
| 5 GHz at 80 MHz or wider, congested, and a 40 MHz channel scores at least 15 points better | Narrow to 40 MHz (a clean 40 beats a crowded 80) |
| 5 GHz narrower than 80 MHz, interference < 15 %, and a clean 80 MHz block exists (score ≤ 8) | Widen to 80 MHz for more speed |
| 2.4 GHz wider than 20 MHz | Back to 20 MHz |
| 2.4 GHz at High/Auto power with two or more APs (not in smart-device mode) | Medium power: smaller overlapping cells, more clients move to 5 GHz |
| 5 GHz clients average weaker than −72 dBm and power is Low/Medium | High power |

In smart-device mode, a 2.4 GHz channel move also needs congestion on at least `PROBLEM_DAYS_2G` of the last
7 days, and channels the radio left recently are skipped (see [No ping-pong](#no-ping-pong)).

### 3. Analysis: Claude review

If an Anthropic API key is set, the agent sends Claude a snapshot of the network:

- each AP and radio with its current settings and 24-hour averages and peaks;
- the 40 strongest neighbouring networks;
- the rule engine's channel scores and its candidate suggestions;
- the last 30 days of changes and their outcomes (kept, rolled back, rejected);
- for each radio: on how many of the last 7 days it was congested, and which channels it left recently;
- the constraints: allowed channels, DFS on/off, maximum width, changes per night, cooldowns, and what each band
  is for in smart-device mode.

No passwords, keys, client names or MAC addresses of client devices are sent.

Claude acts as an RF engineer: it accepts, adjusts or drops the rule engine's ideas, can add its own, and is
told that every change briefly disconnects clients, so it should only suggest changes with a clear benefit.
It returns a structured result (forced JSON schema): an overall **health** rating (good / fair / poor), a
plain-language **summary**, and a list of **proposals**, each with a reason that cites the numbers and an
expected impact.

If Claude is unavailable or the key isn't set, the rule engine's suggestions are used as they are.

### 4. Safety rules

Every proposal, whether from the rule engine or Claude, must pass all of these. Blocked proposals are listed on
the dashboard and in Discord with the reason.

- The AP exists, is online, and has that radio.
- The radio is not 6 GHz and not listed in `EXCLUDE_RADIOS`.
- The radio is not **locked**: no other change for it is approved, being applied or being measured, and it
  wasn't changed in the last `COOLDOWN_HOURS` (default 48 h; 14 days for 2.4 GHz in smart-device mode).
- Something actually changes (no-op fields are dropped).
- 2.4 GHz stays at 20 MHz; 5 GHz width is 20/40/80/160 and at most `MAX_WIDTH_5G`.
- The channel is in the controller's list of legal channels for your country; DFS channels only if `ALLOW_DFS=true`;
  for wide channels, the **whole** bonded block must be allowed.
- Power mode is one of Low / Medium / High / Auto.
- The **same change** was not rejected by you or rolled back in the last 14 days.
- The change doesn't make the radio overlap **more** of your own APs than it does now.
- **No ping-pong:** not back to a channel left in the last `SETTLE_DAYS`, and no channel change on a radio whose
  last channel move made no measurable difference.
- **Smart-device mode (2.4 GHz):** power is never lowered, and a channel change needs a lasting problem.

### 5. Proposals and your decision

Each accepted proposal becomes a numbered card on the dashboard and a message on Discord. If an identical
proposal is already waiting for you, it is kept as is (no duplicates); a different proposal for the same radio
replaces the older one.

```mermaid
stateDiagram-v2
  [*] --> pending: new proposal
  pending --> approved: Approve
  pending --> rejected: Reject
  pending --> expired: no answer in 72 h
  pending --> superseded: newer proposal for same radio
  approved --> applying: maintenance window / Apply now
  applying --> verifying: change sent to controller
  applying --> failed: controller error
  verifying --> kept: better, no difference or inconclusive
  verifying --> rolled_back: worse (automatic) / Undo
  kept --> rolled_back: Undo
```

How much the agent may do on its own is set by `AUTONOMY`:

| Mode | Behaviour |
|---|---|
| `approve` (default) | Nothing changes until you approve it. |
| `auto` | Proposals are approved automatically and applied in the window; you're still notified and rollback still works. |
| `monitor` | Watch and suggest only; nothing is ever applied. |

### 6. Applying changes

- **Approve** → applied in the next maintenance window (`MAINTENANCE_WINDOW`, default 03:00–05:00, your
  `TZ`), at most `MAX_CHANGES_PER_WINDOW` (default 2) per night, oldest first, one per AP at a time.
- **Apply now** → applied immediately, unless another change on the same AP is still being measured.
- Before applying, the agent saves the radio's exact previous settings (including "auto" channel) and a
  24-hour baseline of its metrics.
- Clients on the changed radio reconnect, which usually takes a few seconds.

### 7. Verification and automatic rollback

`VERIFY_HOURS` (default 24, a full day-and-night cycle) after a change, the agent compares three periods of the
same length, ignoring the first 10 minutes after the change while clients reconnect:

```
 control (2 periods before)   before (just before)      after (since the change)
 ├────────────────────────┤  ├────────────────────────┤  ├────────────────────────┤
             └──── natural swing ───┘   ▲ change            │
                 (nothing changed)                          │
                                        └── effect ─────────┘
```

The **natural swing** is how much each metric moved between the two periods before the change, when nothing was
changed. Wi-Fi metrics, retries on a crowded 2.4 GHz band in particular, vary a lot by themselves; an effect smaller
than that swing can't be told apart from an ordinary day.

| Counts as **worse** (any one) | Counts as **better** (any one) |
|---|---|
| Satisfaction down 5 or more | Satisfaction up 2 or more |
| Retries up 5 percentage points or more | Retries down 2 points or more |
| Interference up 15 points or more | Interference down 8 points or more |
| Client link speed down 25 % or more | Client link speed up 10 % or more |

...and, when the swing is known:

- **better** only if the effect is also **bigger than the natural swing**;
- **worse** if the effect is bigger than **half** the swing. The agent undoes changes more readily than it claims
  success.

Link speed is ignored for 2.4 GHz in smart-device mode. The agent needs at least 20 samples with clients in each
period; otherwise it keeps waiting, up to 48 hours, and then keeps the change as "not enough activity to judge".
Without two days of history before the change, the swing is unknown and only the thresholds above apply.

- **Worse** → the previous settings are restored immediately and you get a message saying exactly what got worse.
- **Better** → kept, with a message listing the improvements.
- **Inconclusive** (a threshold was crossed, but within the natural swing) → kept; the channel is then left alone
  for `SETTLE_DAYS`, like "no measurable difference".
- **Neither** → kept, reported as "no measurable difference".

Every result shows the swing it was judged against, e.g. *"retries 30.8% → 9% (normal day-to-day swing ±25%)"*.
It appears in the change history, and future analyses take it into account.

### Smart-device mode for 2.4 GHz

Many homes use 2.4 GHz mainly for smart-home devices: sensors, plugs, cameras. They need a stable connection, not
speed, and every 2.4 GHz channel change disconnects all of them (some reconnect slowly). With
`SMART_DEVICE_MODE_2G=true` (the default):

| Rule | Setting |
|---|---|
| At least 14 days between 2.4 GHz changes (5 GHz keeps `COOLDOWN_HOURS`) | `COOLDOWN_HOURS_2G` [336] |
| A 2.4 GHz channel change needs congestion on at least 3 of the last 7 days, not one bad evening | `PROBLEM_DAYS_2G` [3] |
| 2.4 GHz power is never lowered: distant sensors and cameras need the signal | – |
| 2.4 GHz results are judged on satisfaction, retries and interference, not link speed | – |
| Claude is told what each band is for | – |

### No ping-pong

Each move disconnects clients, so the agent avoids wandering back and forth (both bands, `SETTLE_DAYS` [14]):

- it never moves a radio **back** to a channel it left in the last 14 days (moves that were rolled back don't count);
- after a channel move that made **no measurable difference** (or was inconclusive), the channel is left alone for
  14 days. Width and power changes are still allowed.

### One change per AP at a time

While a change on an AP is being applied or measured, other changes on that AP wait, so each result shows the
effect of one change only. Approved changes on a busy AP are applied in the first maintenance window after the
measurement ends; *Apply now* on a busy AP is refused with an explanation. Other APs aren't held up.

---|---|
| Satisfaction down 5 or more | Satisfaction up 2 or more |
| Retries up 5 percentage points or more | Retries down 2 points or more |
| Interference up 15 points or more | Interference down 8 points or more |
| Client link speed down 25 % or more | Client link speed up 10 % or more |

- **Worse** → the previous settings are restored immediately and you get a message saying exactly what got worse.
- **Better** → kept, with a message listing the improvements.
- **Neither** → kept, reported as "no measurable difference".

The result is shown in the change history, and future analyses take it into account.

---

## Discord

The agent runs as a Discord **bot** (it connects out to Discord; no ports need opening).

| Message | When | Buttons |
|---|---|---|
| 🟢🟡🔴 **Wi-Fi analysis** | After each analysis that has news, and after every *Analyze now* | Health, summary, proposals still waiting, proposals blocked by safety rules and why |
| 📡 **Proposal #N** | New proposal | ✅ Approve · ❌ Reject · ⚡ Apply now |
| | After approval | ⚡ Apply now · ✖️ Cancel |
| | After it's applied or kept | ↩️ Undo |
| 🔧 / ✅ / ➖ / ❔ / ↩️ / ❌ alerts | Applied, improved, no difference, inconclusive, rolled back, failed | |
| ⚠️ / ✅ | AP offline / back online, controller unreachable | |

Proposal messages are **edited in place** as their status changes, so the channel stays tidy. Only the Discord
users in `DISCORD_ALLOWED_USER_IDS` can press the buttons, only in the configured channel, and the bot never
@-mentions anyone.

---

## Web dashboard

`http://<host>:8088`, refreshed every 30 seconds, in light and dark mode, and usable on a phone.

- **Top bar:** controller / AI / Discord / autonomy status, version number, **↻ Reconnect** (restarts the
  controller and Discord connections), **Analyze now**.
- **Network health:** the latest analysis (health, summary), how many proposals are new / waiting / blocked,
  and the blocked ones with reasons.
- **Schedule:** analysis times, maintenance window, next window, last data received, certificate pin, counts of
  kept and rolled-back changes.
- **Waiting for your decision:** proposals with reason, expected impact, confidence and buttons.
- **Access points:** a card per AP; per radio: channel, width, power, a busy-bar split into own traffic vs.
  others, clients, satisfaction and average signal.
- **Metrics:** charts for any AP or all, per band, over 6 h / 24 h / 7 d / 30 d: channel busy vs. interference,
  clients, satisfaction and retries, link speed and signal. Dashed lines mark applied changes.
- **Neighbouring networks:** interference per channel (your channels highlighted) and a table of nearby networks.
- **Change history:** every decision with status and measured result, plus **Undo**.
- **Activity log:** everything the agent did, newest first.

Without `WEB_PASSWORD` the dashboard is view-only.

---

## Requirements

- **UniFi Network Application** (self-hosted controller), tested with **version 10.0** on port 8443.
  UniFi OS consoles (UDM, Cloud Key Gen2+, UCG) are detected automatically but haven't been tested.
- UniFi access points with 2.4 / 5 GHz radios. Developed and tested with a **U6+**.
- A **local admin account** on the controller for the agent (not a Ubiquiti cloud account, no 2FA).
- **Docker**: a Synology NAS with Container Manager (DSM 7.2+), or any Docker host, on Intel/AMD or ARM (64-bit).
  Node.js 22.13+ to run it without Docker.
- Optional but recommended: an **Anthropic API key** (for Claude) and a **Discord bot**.

---

## Setup

### 1. Prepare the UniFi controller

1. **Create a local admin for the agent:** Settings → Admins & Users → Create New → **Restrict to local access
   only**, username e.g. `wifi-agent`, a strong password, a role that can **manage devices** (Site
   Administrator). Don't enable 2FA for it.
2. **Turn off UniFi's own automatic channel optimisation** (*Nightly Channel Optimization* / *Channel AI*, under
   Settings → WiFi / Radio Manager). Otherwise UniFi and the agent will undo each other's changes.

### 2. Claude API key (optional, recommended)

1. <https://console.anthropic.com> → add a little credit under **Billing** (the API is billed separately from a
   Claude.ai subscription).
2. **Limits** → set a monthly spend limit (e.g. $10).
3. **API Keys → Create Key** → copy it into `ANTHROPIC_API_KEY`.

### 3. Discord bot (optional, recommended)

1. In your Discord server, create a channel, e.g. `#wifi-agent`.
2. <https://discord.com/developers/applications> → **New Application** → name it.
3. **Bot** → **Reset Token** → copy into `DISCORD_BOT_TOKEN`. Leave all *Privileged Gateway Intents* off.
4. **OAuth2 → URL Generator** → scope **bot** → permissions **View Channels, Send Messages, Embed Links,
   Read Message History** → open the generated URL → add the bot to your server.
5. Recommended: make the channel **private** (Edit Channel → Permissions → Private Channel) and add the bot to it.
6. Discord → User Settings → Advanced → **Developer Mode** on. Right-click the channel → **Copy Channel ID**
   → `DISCORD_CHANNEL_ID`. Right-click your own name → **Copy User ID** → `DISCORD_ALLOWED_USER_IDS`
   (required, or the buttons stay disabled).

### 4a. Install on a Synology NAS (DSM portal only)

The NAS only needs **two files**: `docker-compose.yml` and your `.env`. The agent itself is downloaded as a
ready-made image from GitHub.

1. **Package Center:** install **Container Manager** and **Text Editor**.
2. **Get the two files:** on the GitHub page of this project, open `docker-compose.yml` and `.env.example` and use
   the **Download raw file** button on each (or **Code → Download ZIP** for everything).
3. **File Station:** in the `docker` shared folder create `unifi-wifi-agent` and upload both files. Rename
   `.env.example` to `.env`.
4. Right-click `.env` → **Open with Text Editor** and fill it in
   (see [the checklist](#using-it-for-your-own-network-checklist)). Set `GITHUB_OWNER` to the GitHub user that
   publishes the image, in lowercase, and `AGENT_VERSION` to the version you want, e.g. `1.3.0`.
5. **Only if the image is private:** Container Manager → **Registry → Settings → Add**: URL `https://ghcr.io`,
   your GitHub username, and as password a GitHub token with the `read:packages` permission.
6. **Container Manager → Project → Create:** name `unifi-wifi-agent`, path `/docker/unifi-wifi-agent`, source
   **Use existing docker-compose.yml** → Next → Done. It downloads the image and starts the agent.
7. Open `http://<nas-ip>:8088` (user `admin`, password = `WEB_PASSWORD`). The version is shown next to the title.
8. **Protect `.env`:** File Station → right-click `.env` → Properties → Permission → leave only administrators.
9. **Firewall:** if the Synology firewall is on, allow the Docker network so the agent can reach a controller on
   the same NAS (Control Panel → Security → Firewall → Edit Rules → Create: Ports *All*, Source *Subnet*
   `172.16.0.0` / `255.240.0.0`, *Allow*, placed **above** any Deny rule). Allow port 8088 only from your LAN.

**Updating to a new version**

1. Read the new version's entry in [CHANGELOG.md](CHANGELOG.md): it says whether `.env` needs anything new.
2. Open `.env` with Text Editor and change `AGENT_VERSION`, e.g. `1.3.0` → `1.4.0`. Save.
3. Container Manager → **Project** → `unifi-wifi-agent` → **Stop** → **Build**. It downloads the new image.
4. Check the version next to the dashboard title.

**Rolling back:** the same steps with the previous version number. History is kept in the `wifi-agent-data`
volume across updates and rollbacks.

**After editing `.env`:** Project → **Stop** → **Build** (a plain restart keeps the old settings).

### 4b. Any other Docker host

```bash
curl -O https://raw.githubusercontent.com/<owner>/unifi-wifi-agent/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/<owner>/unifi-wifi-agent/main/.env.example
# edit .env, then:
docker compose up -d
```

To update, change `AGENT_VERSION` in `.env` and run `docker compose up -d` again.

**Building the image yourself** instead of downloading it: clone the repository and run
`docker compose -f docker-compose.build.yml up -d --build`. On Synology, rename `docker-compose.build.yml` to
`docker-compose.yml` and put the whole project in the folder.

### 5. The first days

Let it collect data for a day or two before approving changes: advice based on 24 h of real traffic is much
better than advice based on an hour. Start with `AUTONOMY=approve`.

---

## Using it for your own network (checklist)

Nothing in the code is specific to one network. Everything personal lives in `.env`, which is never committed
(it's in `.gitignore`). To set it up for a new network, copy `.env.example` to `.env` and fill in:

| Setting | What to put |
|---|---|
| `TZ` | Your timezone, e.g. `Europe/Berlin` or `America/New_York`. Maintenance window and analysis times use it. |
| `GITHUB_OWNER`, `AGENT_VERSION` | Where to download the image from, and which version |
| `UNIFI_URL` | Your controller, e.g. `https://192.168.1.2:8443` |
| `UNIFI_USERNAME`, `UNIFI_PASSWORD` | The local account from setup step 1 |
| `UNIFI_SITE` | Usually `default`. For other sites, use the short site ID shown in the controller's URL. |
| `UNIFI_CERT_FINGERPRINT` | Optional. Leave empty and the agent trusts the controller's certificate on first connect, then refuses any other. |
| `ANTHROPIC_API_KEY` | From setup step 2, or empty for rules only |
| `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`, `DISCORD_ALLOWED_USER_IDS` | From setup step 3, or empty to run without Discord |
| `WEB_PASSWORD` | A long random password for the dashboard |
| `PUBLIC_URL` | Optional: the dashboard's address, used as a link in Discord messages |

Each person needs **their own** controller account, API key and Discord bot. Never share your `.env`: it
contains passwords and keys.

---

## Settings reference

All settings live in `.env`. Defaults in brackets.

| Setting | Meaning |
|---|---|
| `TZ` [UTC] | Timezone for schedules and the maintenance window |
| `GITHUB_OWNER` | Lowercase GitHub user that publishes the image (used by `docker-compose.yml`) |
| `AGENT_VERSION` [latest] | Image version to run, e.g. `1.3.0` |
| `UNIFI_URL` | Controller address (required) |
| `UNIFI_USERNAME` / `UNIFI_PASSWORD` | Local controller account (required) |
| `UNIFI_SITE` [default] | Controller site ID |
| `UNIFI_CERT_FINGERPRINT` | SHA-256 fingerprint of the controller certificate (empty = learn on first connect) |
| `UNIFI_VERIFY_TLS` [false] | `true` only if the controller has a certificate from a real certificate authority |
| `ANTHROPIC_API_KEY` | Claude API key (empty = rule engine only) |
| `AI_MODEL` [claude-opus-5-5] | Claude model |
| `AI_EFFORT` [high] | How hard Claude thinks: `low` … `max` |
| `DISCORD_BOT_TOKEN` / `DISCORD_CHANNEL_ID` | Discord bot and channel (empty = Discord off) |
| `DISCORD_ALLOWED_USER_IDS` | Comma-separated user IDs allowed to press buttons (empty = buttons disabled) |
| `WEB_PORT` [8088] | Dashboard port |
| `WEB_PASSWORD` | Dashboard password, user `admin` (empty = view-only) |
| `PUBLIC_URL` | Dashboard address for links in Discord |
| `ALLOWED_HOSTS` | Extra host names (with dots) used to open the dashboard; IPs and LAN names always work |
| `RATE_LIMIT_PER_MINUTE` [300] | Maximum requests per minute from one address |
| `AUTONOMY` [approve] | `approve`, `auto` or `monitor` |
| `POLL_SECONDS` [60] | How often to read the controller |
| `ANALYZE_AT` [21:00] | Daily analysis times, comma-separated |
| `MANUAL_ANALYZE_MINUTES` [10] | Minimum minutes between *Analyze now* clicks |
| `LOOKBACK_HOURS` [24] | History used by each analysis |
| `MAINTENANCE_WINDOW` [03:00-05:00] | When approved changes are applied |
| `MAX_CHANGES_PER_WINDOW` [2] | Changes per night, at most |
| `COOLDOWN_HOURS` [48] | Minimum time between changes to the same radio |
| `SETTLE_DAYS` [14] | No ping-pong: no return to a channel left within this many days; channel left alone this long after a move without effect |
| `SMART_DEVICE_MODE_2G` [true] | 2.4 GHz serves smart-home devices: stability before speed |
| `COOLDOWN_HOURS_2G` [336] | Minimum time between 2.4 GHz changes in smart-device mode |
| `PROBLEM_DAYS_2G` [3] | Congested days (of the last 7) needed before a 2.4 GHz channel change |
| `PROPOSAL_EXPIRY_HOURS` [72] | Unanswered proposals expire after this |
| `VERIFY_HOURS` [24] | Measuring time before keep / roll back |
| `ALLOW_DFS` [false] | Allow 5 GHz DFS channels 52–144 (more clean channels, but radar can force sudden channel changes) |
| `MAX_WIDTH_5G` [80] | Widest 5 GHz channel allowed |
| `RETENTION_DAYS` [30] | Days of metrics to keep |
| `EXCLUDE_RADIOS` | Radios never to touch, as `<ap-mac>:<band>` (`ng` = 2.4 GHz, `na` = 5 GHz), comma-separated |
| `MOCK_MODE` [false] | Use the simulated controller |

---

## Security

**Built in**

- **Dashboard login** (`WEB_PASSWORD`, user `admin`); without it the dashboard is view-only. 10 wrong passwords
  lock that address out for 15 minutes. The password check doesn't leak timing.
- **Cross-site protection:** state-changing actions only accept requests from the dashboard page itself (custom
  header plus origin checks), so another website can't trigger them. Unknown host names are refused (stops DNS
  rebinding), the page can't be embedded elsewhere (stops clickjacking), and a strict Content Security Policy is set.
- **Controller certificate pinning:** any certificate other than your controller's is refused before the password
  is sent.
- **Discord:** buttons work only for allowed user IDs and only in the configured channel; mentions are disabled.
- **Untrusted network names:** neighbours choose their Wi-Fi names, so names are cleaned and shortened, Claude is
  told to treat them as labels only, and links and mentions are stripped from AI-written text. Even a successful
  trick could only produce a *suggestion* that passes the safety rules, and it still needs your approval.
- **Limited blast radius:** only channel, width and transmit power can change, and every change can be undone.
- **Container:** unprivileged user, read-only filesystem, all Linux capabilities dropped, `no-new-privileges`,
  memory limit.
- **Flood protection:** at most `RATE_LIMIT_PER_MINUTE` (default 300) requests per minute from one address,
  checked before anything else; normal use is about 15.
- **Costs:** *Analyze now* limited to once per 10 minutes.

**Your part**

- **Never expose port 8088 to the internet.** For remote access use a VPN, or a reverse proxy with HTTPS. The
  dashboard itself uses plain HTTP, which is fine on a home LAN.
- Allow port 8088 only from your LAN in your firewall.
- Use a dedicated, local-only controller account for the agent.
- Set a monthly spend limit on the API key.
- Keep `.env` readable by administrators only, and never commit or share it.
- If a key, token or password leaks, reset it at the source and update `.env`.

---

## Costs

One Claude analysis uses roughly 5–6k input and 1–2k output tokens: about **$0.05** with the default model. One
analysis a day is about **$1.50 a month**; each *Analyze now* adds one more. Without an API key the agent costs
nothing to run.

---

## Try it without a real network

A simulated controller with three APs and noisy neighbours is built in:

```bash
npm install
npm run mock:offline     # simulation only: no Claude, no Discord
npm run mock             # simulation, but uses your .env (real Claude and Discord)
```

Open <http://localhost:8088>. Approving and applying changes only affects the simulation; its data is kept in
`./data-mock`. Without a `WEB_PASSWORD`, actions only work from the same computer.

---

## Development and tests

```bash
npm install
npm test                 # unit tests + an end-to-end run against the simulated controller
npm run mock:offline     # dashboard on http://localhost:8088 with a simulated network
```

The tests never contact a real controller, Claude or Discord. They also run automatically on GitHub
(**Actions → CI**) for every push and every pull request.

Dependabot proposes library updates every Monday and GitHub Actions updates monthly. Each proposal is a pull
request that CI tests; merge it when the checks are green.

---

## Releasing a new version

1. Make the changes and run `npm test`.
2. Raise the version in `package.json` (`npm version 1.4.0 --no-git-tag-version` updates `package-lock.json` too).
   Patch = fixes, minor = new features, major = users must change their setup.
3. Add an entry at the top of [CHANGELOG.md](CHANGELOG.md), saying whether `.env` needs changes.
4. Commit and push. Wait for the **CI** check to be green.
5. On GitHub: **Releases → Draft a new release → Choose a tag → type `v1.4.0` → Create new tag**, title `v1.4.0`,
   paste the CHANGELOG entry as the description → **Publish release**.
6. **Actions → Release image** builds and publishes `ghcr.io/<owner>/unifi-wifi-agent:1.4.0` (and `1.4`,
   `latest`). The first build takes 5–10 minutes, later ones a few minutes.
7. Update the NAS as described in [Updating to a new version](#4a-install-on-a-synology-nas-dsm-portal-only).

The release build checks that the tag matches `package.json` and runs the tests first; if either fails, nothing
is published.

---

## Troubleshooting

| Problem | What to check |
|---|---|
| *UNIFI_URL is not set* | Fill in `UNIFI_URL` in `.env`. |
| *UniFi login failed … InvalidPayload* | `UNIFI_PASSWORD` is empty or wasn't saved. |
| *UniFi login failed … api.err.Invalid* | Wrong username or password; it must be a **local** account. |
| *… requires two-factor* | Use a local account without 2FA for the agent. |
| *Changes fail with HTTP 403* | The agent's account can't manage devices. Give it Site Administrator. |
| *No answer from … (timeout)* but the controller opens in your browser | A firewall blocks the container. On Synology, allow subnet `172.16.0.0/255.240.0.0` (see setup step 4a.7). |
| *Cannot reach … (host unreachable)* and the controller container has its own IP (macvlan) | Containers on the same host can't reach a macvlan container. Put the agent on the same macvlan network, or publish the controller's port on the host IP. |
| *Controller certificate changed!* | If you renewed the controller's certificate, put the new fingerprint from the message into `UNIFI_CERT_FINGERPRINT`. If you didn't, someone may be impersonating the controller. |
| Connection drops now and then | Press **↻ Reconnect**; the log names the exact cause. |
| Discord shows *invalid bot token* | Reset the token in the developer portal and update `.env`. |
| Discord online but no messages | Wrong `DISCORD_CHANNEL_ID`, or the bot wasn't added to the private channel. |
| Discord buttons say *disabled* / *not allowed* | Add your user ID to `DISCORD_ALLOWED_USER_IDS`. |
| Dashboard has no buttons | `WEB_PASSWORD` isn't set (view-only). |
| *Unknown host name* | You used a domain name: add it to `ALLOWED_HOSTS`. |
| Times are off by hours | Set `TZ` in `.env` and rebuild. |
| UniFi keeps changing channels back | Turn off Nightly Channel Optimization / Channel AI on the controller. |
| Dashboard still shows the old version after an update | Check `AGENT_VERSION` in `.env` was saved, then Stop → Build. If you build the image yourself: Stop → Clean → delete the `unifi-wifi-agent` image → Build. |
| *set GITHUB_OWNER in .env* | Add `GITHUB_OWNER` (lowercase GitHub username) to `.env`. |
| Image download fails with *denied* or *unauthorized* | The image is private: add `ghcr.io` under Container Manager → Registry (setup step 4a.5), or make the package public on GitHub. |

---

## Limitations

- Tested with one U6+ on a self-hosted Network Application 10.0. Multi-AP behaviour and UniFi OS consoles are
  implemented but less tested.
- 6 GHz radios are monitored, not tuned.
- It can't see interference from non-Wi-Fi sources (microwaves, baby monitors) except indirectly through busy
  time and retries.
- Channel decisions rely on the neighbours your APs can hear; spots in your home far from any AP aren't measured.
- It doesn't change band steering, minimum RSSI, roaming or SSID settings; these often matter too.

---

## REST API

Used by the dashboard. All endpoints except `/healthz` require the dashboard login. POST requests also need the
header `X-Wifi-Agent: 1` and must come from the same origin. More than `RATE_LIMIT_PER_MINUTE` requests per minute
from one address get `429 Too Many Requests`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | Liveness check (no login) |
| GET | `/api/status` | Agent status, schedule, last analysis, warnings |
| GET | `/api/aps` | Access points with current radio state |
| GET | `/api/clients` | Current wireless clients |
| GET | `/api/metrics?ap=&band=&hours=` | Time series for charts |
| GET | `/api/neighbors` | Neighbouring networks |
| GET | `/api/proposals` | Proposals and change history |
| POST | `/api/proposals/:id/:action` | `approve`, `reject`, `apply_now`, `rollback` |
| POST | `/api/analyze` | Run an analysis now |
| POST | `/api/reconnect` | Restart controller and Discord connections |
| GET | `/api/analyses` | Recent analyses |
| GET | `/api/events` | Activity log |

---

## Project structure

```
src/index.js              entry point and scheduler
src/config.js             settings from .env
src/unifi.js              UniFi API client (classic :8443 and UniFi OS), certificate pinning
src/mock-unifi.js         simulated controller for testing
src/collector.js          polling and metric storage
src/analyzer/channels.js  Wi-Fi channel maths (frequencies, bonding, overlap)
src/analyzer/rules.js     rule engine and channel scoring
src/analyzer/thresholds.js when a radio counts as congested
src/analyzer/ai.js        Claude review (structured JSON output)
src/analyzer/index.js     snapshot, safety rules, proposals
src/executor.js           apply, verify, roll back, approvals
src/notify/discord.js     Discord bot with buttons
src/notify/index.js       notification fan-out
src/server.js             REST API and static dashboard
src/security.js           login, cross-site and host checks, security headers
src/sanitize.js           cleaning of untrusted text
src/db.js                 SQLite storage (Node's built-in node:sqlite)
public/                   dashboard (HTML, CSS, JS, Chart.js)
tests/                    unit tests and end-to-end smoke test (npm test)
.github/workflows/        CI (tests) and Release image (Docker build and publish)
.github/dependabot.yml    automatic update proposals
Dockerfile                image definition
docker-compose.yml        run the published image
docker-compose.build.yml  build the image yourself
CHANGELOG.md              what changed in each version
```

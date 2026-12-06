# Changelog

All notable changes, newest first. Versions follow [semantic versioning](https://semver.org):
**major** = you may need to change your setup, **minor** = new features, **patch** = fixes.

Each entry says whether you need to change your `.env`.

## 1.4.0

Based on the first week of real use: fewer and better changes, especially on 2.4 GHz.

**`.env`: change `VERIFY_HOURS=12` to `VERIFY_HOURS=24`** (or delete the line). The new settings below are optional;
their defaults are already active.

### Added
- **Smart-device mode for 2.4 GHz** (`SMART_DEVICE_MODE_2G`, default on): 14 days between 2.4 GHz changes
  (`COOLDOWN_HOURS_2G`), a channel change only after congestion on at least 3 of the last 7 days (`PROBLEM_DAYS_2G`),
  2.4 GHz power is never lowered, results are judged without link speed, and Claude is told the band serves
  smart-home devices.
- **No ping-pong** (`SETTLE_DAYS`, default 14): a radio never moves back to a channel it left recently, and its
  channel is left alone after a move that made no measurable difference.
- **One change per AP at a time:** other changes on an AP wait while one is being measured; *Apply now* on a busy AP
  is refused with an explanation.
- **"Inconclusive" verdict:** effects are compared with the network's own day-to-day swing. Improvements must be
  bigger than the swing, deteriorations bigger than half of it; anything in between is reported as inconclusive.
- Tests for all of the above, including replays of the real week that led to these changes.

### Changed
- Verification now compares a full day after a change with the full day before (`VERIFY_HOURS` default 12 → 24).

### Fixed
- A restarting controller caused "Cannot read properties of null (reading 'filter')": an empty answer is now
  reported clearly and retried on the next poll.
- A restarting controller caused "Provided value cannot be bound to SQLite parameter 8": fields the controller
  hasn't reported yet are stored as empty instead.

## 1.3.1

### Security
- Rate limiting on the whole dashboard and API: at most `RATE_LIMIT_PER_MINUTE` (default 300) requests per
  minute from one address; more get `429 Too Many Requests`. Found by GitHub CodeQL. `.env`: nothing required.

## 1.3.0

### Added
- Ready-made Docker images: every GitHub release is built automatically for Intel/AMD and ARM and published to
  GitHub Container Registry (`ghcr.io/<owner>/unifi-wifi-agent`).
- Automated tests (`npm test`): channel maths, rule engine, rollback verdicts, text cleaning, host checks, and an
  end-to-end run against the simulated controller. They run on GitHub for every push and pull request.
- Dependabot: weekly update proposals for the Node.js libraries, monthly for the GitHub Actions.
- `docker-compose.build.yml` for building the image yourself.
- Detailed README: how the agent works, every threshold, a settings reference and a setup checklist.

### Changed
- `docker-compose.yml` now downloads the image instead of building it. **`.env`: add `GITHUB_OWNER` and
  `AGENT_VERSION`** (see `.env.example`).
- `UNIFI_URL` no longer has a built-in default and must be set in `.env`.
- 6 GHz radios are explicitly excluded from changes (they were never tuned, now the safety rules say so).
- The simulated network uses neutral network names.

## 1.2.0

### Added
- **↻ Reconnect** button on the dashboard: restarts the controller and Discord connections without restarting
  the container. Also shown inside error banners.
- Discord connection errors are shown clearly (invalid token, channel not reachable) instead of "connecting".

### Changed
- NAS instructions use only the DSM web portal.

## 1.1.0

### Fixed
- Connection to the controller dropped every other minute ("fetch failed"): resumed TLS sessions didn't present
  the certificate, so the certificate pin check failed. Every connection now does a full handshake.
- Idle connections are closed after 4 seconds and a dropped connection is retried once.
- The dashboard corrects for a clock difference between the server and your device ("−61 s ago").
- `pids_limit` removed from `docker-compose.yml` (not supported by Synology's kernel).

### Added
- Clear error messages instead of "fetch failed" (refused, timeout, unreachable, certificate changed) and plain
  explanations of UniFi login errors.
- After a failed login the agent waits 5 minutes before retrying, so the controller doesn't block it.
- The version number is shown on the dashboard and in the first log line.

## 1.0.0

### Added
- Monitoring of every AP radio every minute, and of neighbouring networks every 10 minutes.
- Rule engine with channel scoring, plus a daily Claude review with plain-language reasons.
- Safety rules, approve-first proposals, a nightly maintenance window, verification after 12 hours and automatic
  rollback.
- Discord bot with Approve / Reject / Apply now / Undo buttons.
- Web dashboard with charts, neighbour map, change history and activity log.
- Security: dashboard login, cross-site and DNS-rebinding protection, controller certificate pinning, cleaning of
  untrusted network names, hardened container.

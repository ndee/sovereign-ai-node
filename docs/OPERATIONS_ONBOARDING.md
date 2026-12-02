# Sovereign Node Operator Onboarding

## Purpose

Define the operator-facing install and run flow for `sovereign-ai-node`.

This is the phase-A documentation contract for:

- a CLI-first install experience
- a Sovereign Wizard UI (web UI) built on the same backend logic
- a bundled Matrix stack default
- side-by-side use of `openclaw` for runtime inspection and troubleshooting

If the `sovereign-node` CLI or Wizard UI is not implemented yet in your build, this document defines the intended operator flow and command contract.

Normative command and API schemas are defined in `docs/INSTALLER_CONTRACTS.md`.

## Audience

- Self-hosting operators who want the easiest possible setup path
- Engineers implementing the `sovereign-node` CLI and Wizard UI
- Operators who need a concise runbook for first install and verification

## Default Operator Promise (Simple UX)

The target operator experience is intentionally simple:

1. Set IMAP credentials
2. Install
3. Connect Element to Matrix
4. Wait for mail alerts

This is the right UX goal.

## Simple Flow vs Hidden Automation

The simple 4-step promise is only possible if the installer automates the setup work behind it.

The operator should not need to manually do these steps in the default path, but the platform still must do them:

- Validate IMAP connectivity, TLS, and credentials
- Store secrets securely and configure the read-only IMAP plugin
- Install OpenClaw itself (pinned version) using the official OpenClaw installer and skip OpenClaw onboarding
- Install/repair the OpenClaw gateway service after Sovereign writes the runtime config
- Configure OpenClaw with pinned plugins and agent config
- Register core Sovereign agents and cron polling jobs
- Provision the bundled Matrix stack (Synapse, Postgres, reverse proxy, TLS)
- Create Matrix operator and required core-agent accounts
- Create a private alert room and store the room target
- Apply bundled Matrix avatars for the service bot, alert room, and any selected bot packages that ship `avatar.png`
- Run health checks and send a test alert

Details of the bundled Matrix setup are defined in `docs/MATRIX_BUNDLED_SETUP.md`.

## Default Deployment Mode

Phase-A documentation assumes the default path is:

- single Linux host
- bundled Matrix stack (Synapse + Postgres + reverse proxy)
- Docker Compose deployment for the bundled services
- core Sovereign templates instantiated as managed OpenClaw agents
- external Element client (Element Desktop, mobile, or `app.element.io`)

Default operational posture for the bundled profile:

- Matrix federation disabled unless explicitly enabled
- Matrix open registration disabled
- private alert room by default
- alert room encryption disabled by default until bot/plugin E2EE support is validated for the profile

## Install Surfaces (How Operators Interact)

`sovereign-ai-node` supports multiple operator surfaces for the same system.

- `sovereign-node` CLI: easiest happy-path install and reconfigure flows
- Sovereign Wizard UI: guided web setup and status flow
- `openclaw` CLI: runtime-native inspection, debugging, and break-glass operations

Core rule:

- The CLI and Wizard UI must call the same installer/provisioning backend logic.

## Sovereign Runtime Concepts (Operator View)

Operator-facing runtime objects:

- `Sovereign agent templates`
  - Signed/pinned manifests for agent behavior and workspace materialization.
- `Sovereign tool templates`
  - Signed/pinned manifests for least-privilege capability contracts.
- `Sovereign tool instances`
  - Concrete bindings of a tool template to real config/secrets.
- `Sovereign agents`
  - Managed agent instances with their own Matrix identities, workspace, and bound tool instances.

Relevant operator commands:

- `sovereign-node templates list --json`
- `sovereign-node templates install <id>@<version> --json`
- `sovereign-node migrate --status --json`
- `sovereign-node tools list --json`
- `sovereign-node tools create ... --json`
- `sovereign-node tools update ... --json`
- `sovereign-node agents list --json`
- `sovereign-node agents create ... --json`
- `sovereign-node agents update ... --json`
- `sovereign-node agents delete <id> --json`
- `sovereign-node mail-sentinels list --json`
- `sovereign-node mail-sentinels show <id> --json`
- `sovereign-node mail-sentinels create <id> ... --json`
- `sovereign-node mail-sentinels update <id> ... --json`
- `sovereign-node mail-sentinels delete <id> --json`

Contract note:

- CLI JSON output formats and backend job API schemas are defined in `docs/INSTALLER_CONTRACTS.md`

## CLI-First Happy Path

### Prerequisites (Operator Inputs)

The default bundled install still needs a few real inputs:

- A Linux host you control
- `sudo`/root access on that host (default system install path)
- Direct mode: a public domain/subdomain for Matrix (for example `matrix.example.org`) plus DNS access
- Relay mode: no user-managed domain required
  - default managed path: `https://relay.sovereign-ai-node.com` with automatic enrollment
  - custom relay path: relay control URL + enrollment token
  - relay hostname is auto-generated by Sovereign (unique themed node name) and cannot be chosen manually
  - request-file-driven or seeded relay flows may carry `relay.requestedSlug`; the installer should honor it when available and otherwise fall back to a generated relay slug
- Mail server details for the mailbox Mail Sentinel should watch: protocol (IMAP or POP3), hostname, port, TLS mode, email address / username (usually your full email address, depending on your provider), and password or app password
- Outbound network access to the mail server, model provider(s), and Matrix endpoints

### Primary Command (Current Contract)

The supported operator install path is the guided bootstrap script:

For most operators, use:

```bash
curl -fsSL <sovereign-node-installer-url> | sudo bash
```

`sovereign-node install` currently remains an internal scaffold/developer entrypoint. In normal operator flows it exits with a message directing the user back to `scripts/install.sh` unless `SOVEREIGN_INTERNAL_INSTALL=1` is set.

Notes:

- the installer script now starts with an explicit `Install / Update / Exit` action menu in interactive mode
- `Update` reuses existing settings and request file, fetches the selected installer ref/URL before rerunning in update mode, defaults to the latest GitHub release tag when no explicit ref/URL override is supplied (falling back to `main` if that lookup fails), and the CLI entrypoint must run as root (`sudo sovereign-node update`) while still requiring `sovereign-node migrate` first when pending migrations exist
- for legacy single-instance Mail Sentinel installs, `sovereign-node migrate` now carries the active top-level IMAP settings and IMAP secret ref into the installer-managed `mail-sentinel` instance so update can continue without re-entering mailbox credentials
- `Install` on an existing system behaves as reconfigure with prefilled defaults
- `scripts/install.sh` owns OpenClaw installation in the default path.
- Operators should not run `openclaw onboard` in the default Sovereign flow.

### What the guided install flow must do

In the default bundled mode, the installer should perform these steps in order:

1. Run preflight checks (ports, disk, DNS resolution, container runtime, clock).
2. Install OpenClaw CLI using the official OpenClaw installer script (pinned version, `--no-onboard`, non-interactive).
3. Verify the installed OpenClaw version is the Sovereign-pinned compatible version.
4. Collect and test IMAP credentials.
5. Collect Matrix domain settings and apply safe defaults.
6. Provision the bundled Matrix stack.
7. Create Matrix operator account and required core-agent accounts, then apply the bundled Matrix avatars that are present for the service bot, alert room, and managed agents.
8. Create a private alert room and invite operator + core agents.
9. Write Sovereign-managed OpenClaw config/profile and secrets references.
10. Install/repair the OpenClaw gateway service and start it.
11. Install/configure required OpenClaw plugins.
12. Install/pin core templates and instantiate core agent/tool runtime entries.
13. Register `mail-sentinel` polling resources.
14. Run health checks and synthetic hello alerts from core agents.
15. Print Element connection details and next steps.

Current default core instantiation:

- Agents:
  - `mail-sentinel`
  - `node-operator`
- Tool instances:
  - `node-operator-cli` (always)
  - `mail-sentinel-core` (when Mail Sentinel is installed)

### OpenClaw Bootstrap in the Default Sovereign Flow

Sovereign installs OpenClaw on the machine as part of `sovereign-node install`.

Default bootstrap behavior:

- install the current Sovereign-pinned OpenClaw version `2026.8.35` (not floating `latest`) from the locked runtime project in `deploy/openclaw-runtime/`, with its committed lockfile and `undici`, `zod`, `ws`, `tar` and `cross-spawn` overrides
- run `npm ci --omit=dev` in `<prefix>/lib/sovereign-openclaw-runtime` and link `<prefix>/bin/openclaw` to it (`<prefix>` is `<serviceHome>/.npm-global` when unprivileged, npm's global prefix as root)
- require Node.js `>=22.22.3 <23` on the host
- run non-interactively in the installer backend

Sovereign then installs the gateway service after writing Sovereign-managed config:

```bash
openclaw gateway install
```

Use `openclaw gateway install --force` when the installer needs to rewrite an existing service entry.

### CLI Commands for Ongoing Operations

Current operator-facing commands:

- `sovereign-node status`
- `sovereign-node doctor`
- `sudo sovereign-node update`
- `sovereign-node migrate`
- `sovereign-node mail-sentinels list`
- `sovereign-node mail-sentinels show <id>`
- `sovereign-node mail-sentinels create <id> ...`
- `sovereign-node mail-sentinels update <id> ...`
- `sovereign-node mail-sentinels delete <id>`
- `sovereign-node reconfigure matrix`
- `sovereign-node reconfigure openrouter`

### OpenRouter privacy routing

All provider-backed LLM calls (including mail classification through `llm-task`) go
through OpenRouter. The node renders an OpenRouter `provider` routing block into the
managed OpenClaw config so requests only reach endpoints that match the configured
privacy profile. The block is rendered for every OpenRouter model in use: the default
`openrouter.model` and each model a bot pins for itself. The default is strict and
applies without any configuration:

| `openrouter.privacy` field | Default | Effect |
|---|---|---|
| `zdr` | `true` | only zero-data-retention endpoints |
| `dataCollection` | `"deny"` | exclude providers that may retain or train on prompts |
| `allowFallbacks` | `false` | never fall back to providers outside the filtered set |
| `only` | unset | optional allowlist of OpenRouter provider slugs |

Set the fields under `openrouter.privacy` in the install request (or in
`/etc/sovereign-node/sovereign-node.json5`, then re-run the installer / update) to opt
out explicitly, e.g. `"privacy": { "zdr": false, "allowFallbacks": true }`. Pick
models (default and per-bot) that have an eligible endpoint
(`https://openrouter.ai/api/v1/endpoints/zdr`); the bundled default
`qwen/qwen-2.5-7b-instruct` does.

After install, `sovereign-node reconfigure openrouter --provider-only together,deepinfra`
(or `POST /api/reconfigure/openrouter` with `openrouter.privacy.only`) sets the provider
allowlist without a model change; `--provider-only ""` clears it. This path can only narrow
the restrictions: it rejects `zdr: false`, `dataCollection: "allow"` and
`allowFallbacks: true`, and keeps an existing allowlist when only the model or key changes.

`llm-task` additionally runs in a
dedicated empty workspace (`<service home>/llm-task-workspace`) so no bot
instructions or memory files are prepended to classification prompts.

Scaffold / not-yet-production operator surfaces:

- `sovereign-node logs`
- `sovereign-node test-alert`
- `sovereign-node reconfigure imap`

These commands exist today, but they still use scaffold behavior rather than full production-backed implementations.

Operational note for legacy/default Mail Sentinel installs:

- the top-level `imap` section remains the source of truth for the default `mail-sentinel` instance created from older single-instance installs
- if an older migration left the default `mail-sentinel` with stale IMAP values, running `sovereign-node migrate`, `sovereign-node update`, or `sovereign-node reconfigure imap` now repairs that instance from the top-level IMAP config
- if an older migration left the default `mail-sentinel` pinned to a stale Matrix alert room or stale `allowedUsers` MXIDs, running `sovereign-node migrate`, `sovereign-node update`, or `sovereign-node reconfigure matrix` now rotates that instance back to the current bundled Matrix room and homeserver domain

`openclaw` remains fully supported for runtime-native operations:

- `openclaw health`
- `openclaw status --deep`
- `openclaw plugins doctor`
- `openclaw cron list`
- `openclaw cron runs --id <job-id>`
- `openclaw security audit --deep`

### Advanced / Manual OpenClaw Path (Supported, Not Default)

If OpenClaw is already installed on the host, `sovereign-node install` should:

- detect the existing OpenClaw CLI
- reuse it when it matches the Sovereign-pinned compatible version
- repair/reinstall only when incompatible or broken

Even in this path, operators should not run `openclaw onboard` for the default Sovereign install flow.

## Element Connection (Operator Step 3)

After install, the operator connects an Element client to the provisioned Matrix homeserver.

Phase-1 supported client paths:

- Element Desktop
- Element Mobile
- `app.element.io` with a custom homeserver

The installer output should provide:

- Matrix homeserver URL
- operator username (Matrix user ID or localpart)
- one-time onboarding code instructions for `/onboard`
- expected alert room name and room ID
- a quick check command (`sovereign-node test-alert`)

For HTTPS-backed installs, the onboarding flow is:

1. open the printed `/onboard` URL
2. enter the one-time bootstrap code printed by the installer
3. copy the password once into Element
4. if the code is expired or already used, run:

```bash
sudo sovereign-node onboarding issue
```

Security note:

- the operator password is no longer embedded in `/onboard`
- bootstrap codes are single-use and expire after 21 minutes by default

## Wait for Mail Alerts (Operator Step 4)

Before the operator “just waits,” the system must prove the path works.

Required post-install verification:

- Run a synthetic test alert to the Matrix room
- Confirm the `mail-sentinel` polling timer/service exists and is enabled
- Confirm OpenClaw health is green
- Confirm last IMAP credential test succeeded

Minimum runtime signals the operator should be able to inspect:

- last poll time
- last alert time
- last error
- consecutive failure count

## Sovereign Wizard UI (Web UI, Same Backend Logic)

The Wizard UI is a guided alternative to the CLI-first flow and must reuse the same installer/provisioning backend.

Recommended Wizard flow:

1. Preflight
2. IMAP Credentials
3. Matrix Setup (Bundled)
4. Install and Provision
5. Element Connect
6. Send Test Alert
7. Status

Wizard design constraints:

- Do not duplicate provisioning logic in frontend code
- Show step-level progress and failures for long-running installs
- Surface the same defaults as the CLI
- Keep `openclaw` visible for advanced troubleshooting

## Troubleshooting (First Response)

If the simple flow fails, the operator should check these first:

- `sovereign-node doctor`
- `openclaw health`
- `openclaw status --deep`
- OpenClaw CLI/version install sanity (bootstrap script reachability, version pin match)
- Matrix service health and reverse proxy status
- IMAP connectivity test and credential validity
- when Proton Bridge is used in validation flows, validate it on a fresh VM
- alert room target and bot membership

### State directory not writable

An install or update step that fails with `MATRIX_STATE_DIR_UNWRITABLE`, `INSTALL_JOBS_DIR_UNWRITABLE` or `SECRETS_DIR_UNWRITABLE` means the service user cannot create or write one of its state directories (`/var/lib/sovereign-node/bundled-matrix`, `/var/lib/sovereign-node/install-jobs`, `/etc/sovereign-node/secrets`). The error names the directory, the user it must belong to, the required mode, and the exact `sudo mkdir` / `chown` / `chmod` command to run before retrying. The node never relocates these directories elsewhere on its own.

Developer checkouts that cannot write the system paths opt in to a local fallback under `<cwd>/.sovereign-node-dev/` with `SOVEREIGN_NODE_DEV_STATE_FALLBACK=1`. The `pnpm dev:api` and `pnpm dev:cli` scripts set it; nothing in the installed node does.

## Related Docs

- `docs/ARCHITECTURE.md`
- `docs/MAIL_SENTINEL_DESIGN.md`
- `docs/MAIL_INVENTORY.md`
- `docs/MATRIX_BUNDLED_SETUP.md`
- `docs/INSTALLER_CONTRACTS.md`

## Changing settings after install

Settings entered during installation do not require a reinstall to change.
The operator can use the local web UI (Pro) or the CLI:

| Setting | Editable after install | How |
|---|---|---|
| Mail protocol (IMAP ↔ POP3), server, port, TLS, email address / username, password, IMAP folder | yes | web UI *Settings → Mail connection*, or `sovereign-node reconfigure imap …` |
| OpenRouter API key, default model | yes | web UI *Settings → LLM provider*, or `sovereign-node reconfigure openrouter …` |
| OpenRouter provider allowlist | yes | `sovereign-node reconfigure openrouter --provider-only <slugs>` (narrow only; see *OpenRouter privacy routing*) |
| Matrix federation | yes | `sovereign-node reconfigure matrix --federation/--no-federation` |
| Mail Sentinel poll interval, lookback, reminders, digest | yes | `sovereign-node mail-sentinels update <id> …` |
| Node name (relay slug), homeserver domain, Matrix URL | **no** (read-only) | the homeserver identity, relay assignment and TLS certificate are keyed to it; changing it is a re-install/migration |

Mail changes follow **validate → persist → apply**: the new connection is
tested with the new credentials first, and only a successful test replaces
the stored configuration. A failed test leaves the last working connection
active. Existing secrets are never shown back; replacing one requires
entering the new value.

### IMAP vs POP3

IMAP is the recommended protocol. POP3 is supported for providers that only
offer POP3, with these differences:

- Mail Sentinel is read-only over both protocols. The POP3 client has no
  delete command at all, so messages are never removed from the server.
- POP3 has no folders; the *folder* setting is ignored and always `INBOX`.
- POP3 has no server-side search or stable numeric IDs. The node keeps a
  small per-instance index (`/var/lib/sovereign-node/pop3-index/`, mode
  `0600`) mapping each message's UIDL to a stable ID, so restarts do not
  re-process mail. Losing the index resets the watermark; Message-ID
  deduplication in the bot state still prevents duplicate alerts.
- The first scan of a large mailbox is bounded: headers are fetched newest
  first and older mail outside the lookback window is recorded without
  being fetched or reported.
- Only TLS (implicit on 995, or STLS on 110) is accepted for remote hosts.

POP3 has been validated against the dovecot-based test fixture used by the
e2e suite; provider-specific quirks (for example Gmail's POP3 "download
once" behaviour) have not been exhaustively tested.

#### Gmail over POP3

Gmail's POP setting **"Enable POP for all mail"** serves the account's entire
history **oldest first**, a few hundred messages at a time, and only advances
that window when a client downloads the batch. Sovereign's POP3 client is
read-only and never downloads-to-advance, so on an account with old mail the
visible window stays stuck in the past and **new mail never becomes visible**.
The scan reports this as a stuck-window warning instead of a quiet mailbox.

Use one of these instead:

- Set the POP3 username to `recent:you@gmail.com` (note the prefix). Gmail
  then serves the last 30 days of mail regardless of download state — the
  right mode for a read-only watcher.
- Or set Gmail to **"Enable POP for mail that arrives from now on"**; only
  mail arriving after the change becomes visible.

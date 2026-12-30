# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Commits follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).
From this point forward, GitHub Release notes are auto-generated from commit history
by the `.github/workflows/release.yml` workflow.

## [2.16.7](https://github.com/ndee/sovereign-ai-node/compare/v2.16.6...v2.16.7) (2026-12-30)


### Bug Fixes

* **openclaw:** send the provider routing rule with llm-task requests ([#378](https://github.com/ndee/sovereign-ai-node/issues/378)) ([eecacb1](https://github.com/ndee/sovereign-ai-node/commit/eecacb10a475232a612f80472898229fae35bc7d))

## [2.16.6](https://github.com/ndee/sovereign-ai-node/compare/v2.16.5...v2.16.6) (2026-12-04)


### Bug Fixes

* **openclaw:** reinstall the runtime on update when its lock changed ([#376](https://github.com/ndee/sovereign-ai-node/issues/376)) ([3d11634](https://github.com/ndee/sovereign-ai-node/commit/3d1163469bff4f22c1ae5a936108c316a73fc356))

## [2.16.5](https://github.com/ndee/sovereign-ai-node/compare/v2.16.4...v2.16.5) (2026-12-02)


### Bug Fixes

* **openclaw:** override ws, tar and cross-spawn in the OpenClaw runtime lock ([#374](https://github.com/ndee/sovereign-ai-node/issues/374)) ([11bc4dd](https://github.com/ndee/sovereign-ai-node/commit/11bc4dd5aafadf2f93160cc9d420cd65632e0fd7))

## [2.16.4](https://github.com/ndee/sovereign-ai-node/compare/v2.16.3...v2.16.4) (2026-11-25)


### Bug Fixes

* **api:** do not count homeserver-unreachable logins toward the lockout ([#372](https://github.com/ndee/sovereign-ai-node/issues/372)) ([35a13af](https://github.com/ndee/sovereign-ai-node/commit/35a13af1021ffa2ff74b65962c40e827f1b810ec))

## [2.16.3](https://github.com/ndee/sovereign-ai-node/compare/v2.16.2...v2.16.3) (2026-11-17)


### Bug Fixes

* **openclaw:** rewrite OpenClaw's model-unavailable copy in chat replies ([#366](https://github.com/ndee/sovereign-ai-node/issues/366)) ([f48aad3](https://github.com/ndee/sovereign-ai-node/commit/f48aad3b1e3f2f03fd19a3f3f07836fb60f62cfb)), closes [#365](https://github.com/ndee/sovereign-ai-node/issues/365)

## [2.16.2](https://github.com/ndee/sovereign-ai-node/compare/v2.16.1...v2.16.2) (2026-11-16)


### Bug Fixes

* **installer:** bound array and record sizes in installer request contracts ([#369](https://github.com/ndee/sovereign-ai-node/issues/369)) ([a6fde5b](https://github.com/ndee/sovereign-ai-node/commit/a6fde5ba978da58e08f0b0e66747222d9cdf2a59))
* **openclaw:** override undici to 8.12.4 and turn the hosted model catalog refresh off ([#368](https://github.com/ndee/sovereign-ai-node/issues/368)) ([367840c](https://github.com/ndee/sovereign-ai-node/commit/367840cf5439766cac46c13cb00c444983e90e05))

## [2.16.1](https://github.com/ndee/sovereign-ai-node/compare/v2.16.0...v2.16.1) (2026-11-06)


### Bug Fixes

* **installer:** apply the bot sender allowlist when federation is enabled ([#363](https://github.com/ndee/sovereign-ai-node/issues/363)) ([df26e39](https://github.com/ndee/sovereign-ai-node/commit/df26e39ec835c955677680ebf84aa3d4a9e27f5a))

## [2.16.0](https://github.com/ndee/sovereign-ai-node/compare/v2.15.2...v2.16.0) (2026-11-06)


### Features

* **openclaw:** answer typed-tool slash commands without a model ([#358](https://github.com/ndee/sovereign-ai-node/issues/358)) ([c0a091b](https://github.com/ndee/sovereign-ai-node/commit/c0a091bafa81d164dc017d3b4aeae208c1bea9b7))

## [2.15.2](https://github.com/ndee/sovereign-ai-node/compare/v2.15.1...v2.15.2) (2026-11-05)


### Bug Fixes

* **installer:** parse the OpenClaw cron list without a templating round trip ([#357](https://github.com/ndee/sovereign-ai-node/issues/357)) ([7b96c04](https://github.com/ndee/sovereign-ai-node/commit/7b96c049dd78f19ade71b9a978adf385b30c9733))
* **installer:** render a gateway auth token when OpenClaw does not persist one ([#359](https://github.com/ndee/sovereign-ai-node/issues/359)) ([7d6c2dc](https://github.com/ndee/sovereign-ai-node/commit/7d6c2dcbfd98b330cfd29c5c13cba8aa9738f14a))

## [2.15.1](https://github.com/ndee/sovereign-ai-node/compare/v2.15.0...v2.15.1) (2026-11-04)


### Bug Fixes

* **installer:** skip the gateway user-service install when there is no systemd user bus ([#354](https://github.com/ndee/sovereign-ai-node/issues/354)) ([5c0c90b](https://github.com/ndee/sovereign-ai-node/commit/5c0c90b0308049a0a145bc73e5ec769f308243f9))

## [2.15.0](https://github.com/ndee/sovereign-ai-node/compare/v2.14.0...v2.15.0) (2026-11-04)


### Features

* **openclaw:** pin OpenClaw 2026.8.35 and prepare its first start in the install flow ([#350](https://github.com/ndee/sovereign-ai-node/issues/350)) ([fbdcc0e](https://github.com/ndee/sovereign-ai-node/commit/fbdcc0e0660a4c7ecab12fc04e2c8eb23d36ccd6))

## [2.14.0](https://github.com/ndee/sovereign-ai-node/compare/v2.13.2...v2.14.0) (2026-11-04)


### Features

* **openclaw:** install OpenClaw from a locked runtime project and require Node.js &gt;=22.22.3 &lt;23 ([#348](https://github.com/ndee/sovereign-ai-node/issues/348)) ([bc08843](https://github.com/ndee/sovereign-ai-node/commit/bc08843c1e54ee27a9a2b0f0f9aa857764072ed8))
* **openclaw:** render the OpenClaw 2026.8 config shape when 2026.8 is installed ([#349](https://github.com/ndee/sovereign-ai-node/issues/349)) ([4daa6ee](https://github.com/ndee/sovereign-ai-node/commit/4daa6eeb9477821518fd5734e6fbc854b8a81800))

## [2.13.2](https://github.com/ndee/sovereign-ai-node/compare/v2.13.1...v2.13.2) (2026-11-03)


### Bug Fixes

* **matrix:** apply a federation toggle completely or roll it back ([#345](https://github.com/ndee/sovereign-ai-node/issues/345)) ([3b52840](https://github.com/ndee/sovereign-ai-node/commit/3b52840c542186ef924c4e2ff8d7992dafeda5dc))

## [2.13.1](https://github.com/ndee/sovereign-ai-node/compare/v2.13.0...v2.13.1) (2026-11-03)


### Bug Fixes

* **matrix:** allow the docker helper to recreate one service so the federation toggle works for the service user ([#344](https://github.com/ndee/sovereign-ai-node/issues/344)) ([d4311a9](https://github.com/ndee/sovereign-ai-node/commit/d4311a9972009267b81d8b4a96b033d376285a10))

## [2.13.0](https://github.com/ndee/sovereign-ai-node/compare/v2.12.3...v2.13.0) (2026-11-02)


### Features

* **cli:** optional reconcile --refresh-runtime re-renders the OpenClaw runtime and restarts the gateway ([#340](https://github.com/ndee/sovereign-ai-node/issues/340)) ([7a71a1b](https://github.com/ndee/sovereign-ai-node/commit/7a71a1b5370fd7dccebf90491539aee85449643f))

## [2.12.3](https://github.com/ndee/sovereign-ai-node/compare/v2.12.2...v2.12.3) (2026-11-02)


### Bug Fixes

* **matrix:** upgrade bundled Synapse to v1.164.1 ([#336](https://github.com/ndee/sovereign-ai-node/issues/336)) ([c389b6e](https://github.com/ndee/sovereign-ai-node/commit/c389b6e9f41e0a0c36cdd8a65def395c7e0eab8f))

## [2.12.2](https://github.com/ndee/sovereign-ai-node/compare/v2.12.1...v2.12.2) (2026-10-31)


### Bug Fixes

* **installer:** fail fast on unwritable state dirs instead of silently relocating them ([#328](https://github.com/ndee/sovereign-ai-node/issues/328)) ([f2ea501](https://github.com/ndee/sovereign-ai-node/commit/f2ea501e650affbd6551384e72ae1ec3e0d8b6c6))

## [2.12.1](https://github.com/ndee/sovereign-ai-node/compare/v2.12.0...v2.12.1) (2026-10-30)


### Bug Fixes

* **installer:** allow-list each sandboxed program by its resolved path ([#330](https://github.com/ndee/sovereign-ai-node/issues/330)) ([7ef7d73](https://github.com/ndee/sovereign-ai-node/commit/7ef7d73976e3ac5bf5a1168c6d76e249a417b213))

## [2.12.0](https://github.com/ndee/sovereign-ai-node/compare/v2.11.2...v2.12.0) (2026-10-24)


### Features

* **installer:** set the OpenRouter routing restrictions after install ([#326](https://github.com/ndee/sovereign-ai-node/issues/326)) ([9767561](https://github.com/ndee/sovereign-ai-node/commit/9767561a385d762f617f1af3bce05e97c4fe1ea2))


### Bug Fixes

* **installer:** run service-user programs from the fixed system path, not the installer's PATH ([#324](https://github.com/ndee/sovereign-ai-node/issues/324)) ([2e03c07](https://github.com/ndee/sovereign-ai-node/commit/2e03c071160cc5b59fe20523661548b41c28f39a))

## [2.11.2](https://github.com/ndee/sovereign-ai-node/compare/v2.11.1...v2.11.2) (2026-10-23)


### Bug Fixes

* **release:** read the release PR merge commit reliably and fail closed when it is unreadable ([#321](https://github.com/ndee/sovereign-ai-node/issues/321)) ([c7246e6](https://github.com/ndee/sovereign-ai-node/commit/c7246e6b39e3e854a7cbd40757e33ebbe49b5816))

## [2.11.1](https://github.com/ndee/sovereign-ai-node/compare/v2.11.0...v2.11.1) (2026-10-23)


### Bug Fixes

* **installer:** keep secrets out of the process arguments of privileged calls ([#319](https://github.com/ndee/sovereign-ai-node/issues/319)) ([ba5175c](https://github.com/ndee/sovereign-ai-node/commit/ba5175c60bc96665cb91882645ef948d3d5753b9))

## [2.11.0](https://github.com/ndee/sovereign-ai-node/compare/v2.10.0...v2.11.0) (2026-10-21)


### Features

* **installer:** narrow the service user's sudo rules and drop the container-runtime group ([#313](https://github.com/ndee/sovereign-ai-node/issues/313)) ([432ac0f](https://github.com/ndee/sovereign-ai-node/commit/432ac0fd4a826fb23b3eca600c8303ac2d80cc00))
* **matrix:** harden the bundled homeserver's reverse-proxy edge ([#305](https://github.com/ndee/sovereign-ai-node/issues/305)) ([3467285](https://github.com/ndee/sovereign-ai-node/commit/34672856dc0500c6aa954a56124ed7cb7cd95200)), closes [#304](https://github.com/ndee/sovereign-ai-node/issues/304)
* **openclaw:** typed tool for bot commands and a dedicated scan agent ([#309](https://github.com/ndee/sovereign-ai-node/issues/309)) ([ffd5c6c](https://github.com/ndee/sovereign-ai-node/commit/ffd5c6cb2f64f8cbd84f29ec9598603887725965))

## [2.10.0](https://github.com/ndee/sovereign-ai-node/compare/v2.9.0...v2.10.0) (2026-10-21)


### Features

* **installer:** sandbox the OpenClaw gateway and bot scan units ([#311](https://github.com/ndee/sovereign-ai-node/issues/311)) ([f507a81](https://github.com/ndee/sovereign-ai-node/commit/f507a81d6cbfa21fd9badc2140afcc2e18a16cf7))
* **openclaw:** restrictive agent tool defaults for the gateway ([#307](https://github.com/ndee/sovereign-ai-node/issues/307)) ([bb81166](https://github.com/ndee/sovereign-ai-node/commit/bb81166744e50f30cf5f3a355e84f87e7916f538)), closes [#306](https://github.com/ndee/sovereign-ai-node/issues/306)

## [2.9.0](https://github.com/ndee/sovereign-ai-node/compare/v2.8.0...v2.9.0) (2026-10-19)


### Features

* **cli:** read-only mail-inventory command and integrity counts in diagnostics ([#302](https://github.com/ndee/sovereign-ai-node/issues/302)) ([35431ad](https://github.com/ndee/sovereign-ai-node/commit/35431ad0fdee5aa46f0f20bf5df6db51e7017b31))

## [2.8.0](https://github.com/ndee/sovereign-ai-node/compare/v2.7.1...v2.8.0) (2026-10-12)


### Features

* **installer:** wait for the OpenClaw gateway with a deadline and report not-ready honestly ([#298](https://github.com/ndee/sovereign-ai-node/issues/298)) ([a83036d](https://github.com/ndee/sovereign-ai-node/commit/a83036db51f5d1b74cb08697079c5bfbb9bfe6f7))


### Bug Fixes

* **openclaw:** keep OpenClaw's plugin caches across gateway restarts ([#297](https://github.com/ndee/sovereign-ai-node/issues/297)) ([2a622f7](https://github.com/ndee/sovereign-ai-node/commit/2a622f728d2f3e44a9455e5bf0775b1c76ee0f67)), closes [#289](https://github.com/ndee/sovereign-ai-node/issues/289)

## [2.7.1](https://github.com/ndee/sovereign-ai-node/compare/v2.7.0...v2.7.1) (2026-10-07)


### Bug Fixes

* **installer:** apply OpenRouter privacy routing to every agent model ([#295](https://github.com/ndee/sovereign-ai-node/issues/295)) ([a545ffc](https://github.com/ndee/sovereign-ai-node/commit/a545ffc4e81d97fc032df37887b5e25bfaff5a92))

## [2.7.0](https://github.com/ndee/sovereign-ai-node/compare/v2.6.2...v2.7.0) (2026-10-06)


### Features

* mask public IP and MAC addresses in diagnostics exports ([#292](https://github.com/ndee/sovereign-ai-node/issues/292)) ([2771699](https://github.com/ndee/sovereign-ai-node/commit/2771699afb5266fcb5c6e0bad228825f7201aac6))

## [2.6.2](https://github.com/ndee/sovereign-ai-node/compare/v2.6.1...v2.6.2) (2026-10-04)


### Bug Fixes

* **installer:** give the service user every bot workspace dir the installer creates ([#290](https://github.com/ndee/sovereign-ai-node/issues/290)) ([c8162ab](https://github.com/ndee/sovereign-ai-node/commit/c8162ab58e9752958234ad6d68353a2bdb1825bc)), closes [#235](https://github.com/ndee/sovereign-ai-node/issues/235)

## [2.6.1](https://github.com/ndee/sovereign-ai-node/compare/v2.6.0...v2.6.1) (2026-10-01)


### Bug Fixes

* **installer:** resolve the OpenClaw gateway unit from the service user's npm prefix ([#286](https://github.com/ndee/sovereign-ai-node/issues/286)) ([e68689d](https://github.com/ndee/sovereign-ai-node/commit/e68689ded43a53868ee6a53117564bdde79bb6bf)), closes [#285](https://github.com/ndee/sovereign-ai-node/issues/285)

## [2.6.0](https://github.com/ndee/sovereign-ai-node/compare/v2.5.12...v2.6.0) (2026-09-27)


### Features

* install-failure diagnostics bundle and ./support export ([#283](https://github.com/ndee/sovereign-ai-node/issues/283)) ([2272047](https://github.com/ndee/sovereign-ai-node/commit/22720476fed85c2dd2cbda34d94f01815532b9d0))

## [2.5.12](https://github.com/ndee/sovereign-ai-node/compare/v2.5.11...v2.5.12) (2026-09-20)


### Bug Fixes

* **openclaw:** only attempt the gateway sudo-user retry as root ([#279](https://github.com/ndee/sovereign-ai-node/issues/279)) ([fcd2f59](https://github.com/ndee/sovereign-ai-node/commit/fcd2f5955b855dca0dd0725655097b5ca42ff489))

## [2.5.11](https://github.com/ndee/sovereign-ai-node/compare/v2.5.10...v2.5.11) (2026-09-19)


### Bug Fixes

* **installer:** fail closed when declared bot systemd units compile to nothing ([#277](https://github.com/ndee/sovereign-ai-node/issues/277)) ([b5a5884](https://github.com/ndee/sovereign-ai-node/commit/b5a58842b709fe351e45a3a03725c83550f79ef4))

## [2.5.10](https://github.com/ndee/sovereign-ai-node/compare/v2.5.9...v2.5.10) (2026-09-19)


### Bug Fixes

* **installer:** require a version for the version pin, stop relocating secrets silently, and un-hollow the apply test ([#273](https://github.com/ndee/sovereign-ai-node/issues/273)) ([557e253](https://github.com/ndee/sovereign-ai-node/commit/557e2536d7586fdacb8e1a7b1f8eb86cc592c3d0))

## [2.5.9](https://github.com/ndee/sovereign-ai-node/compare/v2.5.8...v2.5.9) (2026-09-19)


### Bug Fixes

* **installer:** resolve OpenClaw CLI spawns and stop scoring unverifiable probes as present ([#272](https://github.com/ndee/sovereign-ai-node/issues/272)) ([f073b74](https://github.com/ndee/sovereign-ai-node/commit/f073b74f53a26ee984b218e442bc131b97e51a71))

## [2.5.8](https://github.com/ndee/sovereign-ai-node/compare/v2.5.7...v2.5.8) (2026-09-19)


### Bug Fixes

* **openclaw:** resolve CLI spawns on the npm-prefix lookup PATH ([#270](https://github.com/ndee/sovereign-ai-node/issues/270)) ([9535f5d](https://github.com/ndee/sovereign-ai-node/commit/9535f5d91928ac75340f21f210e96407f35adcce))

## [2.5.7](https://github.com/ndee/sovereign-ai-node/compare/v2.5.6...v2.5.7) (2026-09-19)


### Bug Fixes

* **installer:** default spawns to a traversable working directory ([#268](https://github.com/ndee/sovereign-ai-node/issues/268)) ([beefe83](https://github.com/ndee/sovereign-ai-node/commit/beefe831510d09e83d2e22b60a3109e1101526ad))

## [2.5.6](https://github.com/ndee/sovereign-ai-node/compare/v2.5.5...v2.5.6) (2026-09-18)


### Bug Fixes

* **openclaw:** spawn helpers from a traversable working directory ([#265](https://github.com/ndee/sovereign-ai-node/issues/265)) ([8df9678](https://github.com/ndee/sovereign-ai-node/commit/8df9678870152d0639f9dc58748282fa48ee0599))

## [2.5.5](https://github.com/ndee/sovereign-ai-node/compare/v2.5.4...v2.5.5) (2026-09-18)


### Bug Fixes

* **openclaw:** stop reporting a failed spawn as exit 0 ([#263](https://github.com/ndee/sovereign-ai-node/issues/263)) ([fd1f0e4](https://github.com/ndee/sovereign-ai-node/commit/fd1f0e4cc11681c21accb046f81beee86844f3b2))

## [2.5.4](https://github.com/ndee/sovereign-ai-node/compare/v2.5.3...v2.5.4) (2026-09-18)


### Bug Fixes

* **openclaw:** detect the CLI on the npm prefix the install targeted ([#261](https://github.com/ndee/sovereign-ai-node/issues/261)) ([ac2386d](https://github.com/ndee/sovereign-ai-node/commit/ac2386dc50a5c891ab77d14dc9df58ad01a6482d))

## [2.5.3](https://github.com/ndee/sovereign-ai-node/compare/v2.5.2...v2.5.3) (2026-09-18)


### Bug Fixes

* **contracts:** let a redacted relay request survive read-back ([#259](https://github.com/ndee/sovereign-ai-node/issues/259)) ([b4370b7](https://github.com/ndee/sovereign-ai-node/commit/b4370b71377599c9a8bec9d341f83563e37fe76a)), closes [#257](https://github.com/ndee/sovereign-ai-node/issues/257)

## [2.5.2](https://github.com/ndee/sovereign-ai-node/compare/v2.5.1...v2.5.2) (2026-09-17)


### Bug Fixes

* **installer:** persist canonical web install request ([#256](https://github.com/ndee/sovereign-ai-node/issues/256)) ([a295420](https://github.com/ndee/sovereign-ai-node/commit/a2954203375cbcc2076a5ddb755b38046fb1d49c))
* **installer:** redact relay tokens from persisted install requests ([#257](https://github.com/ndee/sovereign-ai-node/issues/257)) ([4228f14](https://github.com/ndee/sovereign-ai-node/commit/4228f14d4e1a8e6c33d6c99907f58a7721fc82b2))

## [2.5.1](https://github.com/ndee/sovereign-ai-node/compare/v2.5.0...v2.5.1) (2026-09-16)


### Bug Fixes

* **openclaw:** install into a writable npm prefix when unprivileged ([#254](https://github.com/ndee/sovereign-ai-node/issues/254)) ([a53bb68](https://github.com/ndee/sovereign-ai-node/commit/a53bb6894055b577c62ef3ff7540e307fde3bba1))

## [2.5.0](https://github.com/ndee/sovereign-ai-node/compare/v2.4.0...v2.5.0) (2026-09-09)


### Features

* **installer:** consume prebuilt node runtime ([#252](https://github.com/ndee/sovereign-ai-node/issues/252)) ([e9817b7](https://github.com/ndee/sovereign-ai-node/commit/e9817b77ca9a1d0beee73ec0703c102ddf8ce159))

## [2.4.0](https://github.com/ndee/sovereign-ai-node/compare/v2.3.10...v2.4.0) (2026-09-07)


### Features

* add immutable release artifact automation ([#248](https://github.com/ndee/sovereign-ai-node/issues/248)) ([2e92fe2](https://github.com/ndee/sovereign-ai-node/commit/2e92fe20942d0bb2dd440efc750d5208bf1e5039))


### Bug Fixes

* **bots:** classify transient POP3 login refusals instead of blaming credentials ([#244](https://github.com/ndee/sovereign-ai-node/issues/244)) ([c8c39b3](https://github.com/ndee/sovereign-ai-node/commit/c8c39b3c8b5548ac5f99e80f129c76e4846542cf))
* **deploy:** resolve example install-request openclaw version through the pin alias ([#246](https://github.com/ndee/sovereign-ai-node/issues/246)) ([3269e63](https://github.com/ndee/sovereign-ai-node/commit/3269e63a95ce744dbfd772c9bf7c1a0a1d768f1b))
* **pop3:** report a stuck POP3 window instead of a silent quiet mailbox ([#243](https://github.com/ndee/sovereign-ai-node/issues/243)) ([5d862a4](https://github.com/ndee/sovereign-ai-node/commit/5d862a460af9097fb64695e183a32177ff373294))

## [Unreleased]

## [2.3.10] - 2026-08-24

POP3 support and real mail reconfiguration with post-install Settings UI, OpenRouter privacy routing, and security hardening (LAN-bound Pro API, secret-free install job records, per-node relay enrollment secret)

### Added

- POP3 as a second mail protocol for Mail Sentinel (`imap.protocol: "pop3"`), backed by a dependency-free read-only POP3 client (no `DELE`) and a per-instance UIDL index that gives the scan loop stable, monotonic IDs and a `uidValidity` token.
- Real `sovereign-node reconfigure imap` / `POST /api/reconfigure/imap`: replace the mail connection after install with validate → persist → apply semantics; a failed connection test leaves the working configuration untouched.
- `GET /api/reconfigure/settings`: non-secret settings summary (secret presence flags only) with explicit `editable: false` markers for the homeserver identity and relay slug.
- `POST /api/install/test-openrouter` and pre-persist validation of replacement OpenRouter keys in `reconfigure openrouter`.

### Changed

- Mail account field is labelled **Email address / username** ("Usually your full email address, depending on your mail provider") in the setup UI, terminal installer and CLI help.
- Existing installs need no migration: a missing `imap.protocol` means IMAP everywhere.

## [2.3.9] - 2026-08-20

mail-sentinel scan reliability: lobster CLI resolution, bot-unit npm PATH, IMAP error surfacing and opening-search retry

- **Turn an IMAP socket timeout into a structured error instead of a crash, and stop the idle timeout undercutting the caller's budget.** `runWithImapClient` never listened for the client's `'error'` event, so imapflow's idle `Socket timeout` (`ETIMEOUT`) mid-search/read was thrown as an uncaught exception: `sovereign-tool imap-search-mail` died with a Node stack trace instead of the `{ ok:false, error }` envelope, and the bot/journal saw a crash dump. The client error is now captured and surfaced as `IMAP_CONNECTION_LOST` (retryable, with the strategy, reason and code), and the idle socket timeout is floored at 60 s (connect/greeting stay at the call timeout) so a remote provider that answers late (Gmail, 3–59 s observed for a small `SINCE` search) is not cut off at 30 s while the caller still has 60 s. ([#231](https://github.com/ndee/sovereign-ai-node/issues/231))
- **Put the service user's npm prefix on every bot unit's `PATH`.** `ensureLobsterCliInstalled` installs the lobster CLI into `<service home>/.npm-global/bin` and relied on a `10-lobster-path.conf` drop-in that never existed, while bot units (mail-sentinel's scan unit) render the manifest's literal system `PATH` — so on every install where lobster lived only in that prefix (Pro web installer, Pi image) the semantic reviewer failed with `spawn lobster ENOENT` on every candidate. The host-resource renderer now prepends the resolved `<getent passwd home>/.npm-global/bin` (same resolution and fallback as the install/probe) to any `PATH` a bot-declared systemd unit sets, once, so the unit can reach what the installer installed. ([#232](https://github.com/ndee/sovereign-ai-node/issues/232))

## [2.3.5] - 2026-07-02

Patch hardening ARM (aarch64) relay-passthrough installs so they succeed without manual intervention.

- **Pin the passthrough Caddy image by digest and pull images before starting the stack.** v2.3.4 published the `sovereign-caddy-desec` image as multi-arch, but the image was still referenced by tag and the installer's `docker compose up` never re-pulls a cached tag — so an ARM node that had cached the old amd64-only image kept crash-looping the reverse-proxy (`exec format error`) and never obtained its TLS cert. `DEFAULT_CADDY_DESEC_IMAGE` is now pinned to the multi-arch index digest (a digest reference cannot be satisfied by a stale cached tag), and `ensureStackRunning` now runs a best-effort `docker compose pull` before `up` (non-fatal: an offline/registry hiccup never blocks a node that already has its images). ([#213](https://github.com/ndee/sovereign-ai-node/pull/213))

See the [v2.3.5 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.3.5) for the full commit list.

## [2.3.4] - 2026-07-01

Patch release fixing ARM (aarch64) relay-passthrough installs, Mail Sentinel's semantic reviewer, and managed Matrix bots crash-looping over E2EE on fresh installs.

- **Publish the passthrough Caddy image as a multi-arch manifest (add `linux/arm64`).** `ghcr.io/ndee/sovereign-caddy-desec` was published amd64-only, so on ARM nodes (e.g. Raspberry Pi) the reverse-proxy container crash-looped with `exec format error` — the passthrough node never obtained its own TLS cert and the install failed at smoke checks. CI now builds with QEMU + `platforms: linux/amd64,linux/arm64`. ([#211](https://github.com/ndee/sovereign-ai-node/pull/211))
- **Reach the lobster CLI as the service user and drop the reasoning-on default model.** Fixes Mail Sentinel's "semantic reviewer unavailable" (#208): the lobster CLI was installed under the wrong `HOME` (root's npm prefix, mode 0700) so the scan service running as the service user could not find it. The installer now resolves the configured service user's home via `getent passwd` and probes lobster by absolute path (no sudo delegation, which had broken under a cleaned sudo `PATH`). ([#209](https://github.com/ndee/sovereign-ai-node/pull/209), [#210](https://github.com/ndee/sovereign-ai-node/pull/210))
- **Make the Matrix crypto runtime dir writable for the service user.** On a fresh install the OpenClaw Matrix extension downloads its E2EE crypto runtime binary on demand at gateway startup into a root-owned package dir; the gateway runs as the service user and could not write there, so E2EE never bootstrapped and managed Matrix bots crash-looped (scanning IMAP but never replying in Matrix, while status still reported them healthy). ([#209](https://github.com/ndee/sovereign-ai-node/pull/209))

See the [v2.3.4 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.3.4) for the full commit list.

## [2.3.3] - 2026-06-26

Patch refining the relay-passthrough onboarding flow: the installers no longer reveal an onboarding URL/QR before the page is actually serving.

- **Gate the onboarding URL/QR reveal on page readiness.** Since the relay moved to TLS passthrough (deSEC DNS-01), a relay-passthrough node terminates its own HTTPS and its onboarding page is unreachable for the minutes its Let's Encrypt certificate takes to issue. Both installers previously revealed the onboarding URL/QR immediately on install success, handing operators a link/QR that did not load yet. A new readiness gate is now polled before the reveal: a single fast GET of the public onboarding URL (`getMatrixOnboardingReadiness()` → `{ ready, url, mode, status?, reason? }`, exposed as `GET /api/onboarding/ready` and the `sovereign-node onboarding ready [--wait]` subcommand), with per-mode TLS handling and a per-mode timeout that reveals-with-warning rather than blocking. The deadline grows as the real mode is learned, so an early config-not-found reading does not cap a relay-passthrough wait at the short default; the CLI exits 0 even on timeout so `set -e` install scripts never abort. ([#205](https://github.com/ndee/sovereign-ai-node/pull/205))

See the [v2.3.3 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.3.3) for the full commit list.

## [2.3.2] - 2026-06-25

Patch fixing a deSEC-token **trap** that could leave a node fail-closed while refreshing to TLS passthrough on upgrade.

- **Force a fresh deSEC token mint on the passthrough refresh.** When a legacy node refreshes to passthrough on upgrade, it now sends `rotateDns01: true`. This path only runs for a node that is still legacy (no `dns01` yet), so it has no deSEC token secret. Previously, if a prior refresh attempt minted a token (so the relay assignment carried a `desecTokenId`) but then failed downstream before the node persisted the secret (e.g. a bundled-Matrix `:8008` port conflict), every later refresh hit the relay's `needsMint=false` path and got the token id back **without** the secret — so the node could never obtain it and the enroll failed closed (`RELAY_ENROLL_INVALID`) on every retry. Sending `rotateDns01` makes the relay always re-mint and return the secret inline, breaking the trap. ([#203](https://github.com/ndee/sovereign-ai-node/pull/203))

## [2.3.1] - 2026-06-24

Patch enabling the TLS-passthrough **upgrade flip** for nodes that are already enrolled on a managed relay. Before this, an enrolled node stuck in legacy `http` mode (e.g. one enrolled before the relay gained passthrough support) could never move to passthrough through the installer: the enrollment step reused the persisted legacy assignment and never re-contacted the relay, and a forced fresh enroll would mint a new random slug, changing the node's public hostname.

- **Refresh an enrolled managed-relay node to TLS passthrough on upgrade.** When an upgrade finds an existing relay enrollment that is still legacy (`http`, no `dns01`), the installer re-contacts the relay with the node's **existing slug** plus `capabilities: ["tls-passthrough"]`, using a **stable `/etc/machine-id`-derived installation id** so the relay recognises the existing assignment and upgrades it in place. The relay only acts when it holds a deSEC owner token (the kill switch is unchanged); otherwise the node stays legacy. The refresh **fails closed** — it keeps the working legacy enrollment (never changing the public hostname, never breaking a working node) when the relay returns a different slug, returns `http`, or the request fails. Fresh installs, custom relays, already-passthrough nodes, and the deSEC kill switch are unaffected. ([#201](https://github.com/ndee/sovereign-ai-node/pull/201))

See the [v2.3.1 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.3.1) for the full commit list.

## [2.3.0] - 2026-06-24

Minor release introducing **node-side TLS passthrough**: a node can terminate its own TLS (Let's Encrypt via deSEC DNS-01) so the managed relay forwards only ciphertext and can no longer read node traffic. Passthrough stays dormant until the relay grants it (the relay's deSEC owner token is the kill switch); without it, nodes continue to enroll in legacy `http` mode where the relay terminates TLS. Mode is decided per node at enroll/re-enroll time, not by node version.

- **Node-side TLS passthrough.** When the relay returns a `dns01` block at enrollment, the node builds a Caddy image carrying the `caddy-dns/desec` plugin, obtains its own certificate via deSEC DNS-01, and registers a `type=https` SNI-passthrough proxy on the relay. The installer advertises `capabilities: ["tls-passthrough"]`; the relay only honors it when it holds a deSEC owner token. ([#194](https://github.com/ndee/sovereign-ai-node/pull/194))
- CI builds and publishes the `sovereign-caddy-desec` image (the passthrough Caddy build with the deSEC DNS-01 provider). ([#195](https://github.com/ndee/sovereign-ai-node/pull/195))
- Fix passthrough Caddy config: emit the **block form** of the deSEC `tls` directive (`tls { dns desec { token … } }`) and add DNS-01 `propagation_delay`/`propagation_timeout`/`resolvers`. The previous inline form was rejected by the caddy-dns/desec plugin (crash-looping config adaptation), and the missing propagation settings raced deSEC's TTL so the certificate never issued in the smoke window. ([#196](https://github.com/ndee/sovereign-ai-node/pull/196))
- Fix relay **re-enroll/upgrade** dropping the `dns01` block: an already-enrolled passthrough node no longer silently re-renders to a legacy plaintext `:80` site on re-install. The reuse path now preserves `dns01`, and the post-install probe fails **closed** on a passthrough→legacy downgrade instead of skipping. ([#197](https://github.com/ndee/sovereign-ai-node/pull/197))
- Document the relay TLS-passthrough vs. legacy-http enrollment story in `docs/INSTALLER_CONTRACTS.md`, and align the documented `InstallRequest.relay` schema with the real contract (`tunnel.type`, `relay.dns01`). Mode is gated by the relay's deSEC token and applied per node on enroll/re-enroll — node version does not gate the mode. ([#198](https://github.com/ndee/sovereign-ai-node/pull/198))
- Widen the passthrough install smoke-check window to account for DNS-01 propagation, so a node that correctly obtains its certificate after deSEC propagation no longer fails with a spurious `SMOKE_CHECKS_FAILED`. Fail-closed semantics are unchanged. ([#199](https://github.com/ndee/sovereign-ai-node/pull/199))

See the [v2.3.0 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.3.0) for the full commit list.

## [2.2.3] - 2026-06-12

Patch fixing a relay-mode install failure where the managed relay tunnel never starts.

- Fix relay-mode `SMOKE_CHECKS_FAILED` ("Managed relay tunnel service is not running"): the runtime API service runs unprivileged, but the relay tunnel installer wrote its systemd unit to root-owned `/etc/systemd/system/` with a plain write and ran `systemctl` directly — so the write failed with `EACCES`, the error was swallowed, and the install only failed later at smoke checks with a misleading message. The relay path now reuses the gateway installer's privileged pattern (`sudo -n tee` on `EACCES`/`EPERM`, `sudo -n systemctl` on polkit interactive-auth), honors `SOVEREIGN_NODE_SYSTEMD_UNIT_DIR`, and surfaces a failed install at the `openclaw_configure` step as `RELAY_TUNNEL_INSTALL_FAILED` instead of as a vague smoke-check failure. ([#191](https://github.com/ndee/sovereign-ai-node/pull/191))

See the [v2.2.3 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.2.3) for the full commit list.

## [2.2.2] - 2026-06-04

Patch fixing a bundled-Matrix install failure on hosts with leftover containers from prior install attempts.

- Fix [#179](https://github.com/ndee/sovereign-ai-node/issues/179): when a different compose project's Synapse already owns `127.0.0.1:8008`, the install no longer silently bootstraps against the wrong homeserver (which surfaced as `MATRIX_LOGIN_FAILED` / 500 `M_UNKNOWN` at `matrix_bootstrap_accounts`). The installer now validates actual container state after `docker compose up` (instead of trusting its exit code), detects the cross-project port conflict — including when the failure is only in the container's `.State.Error` after a `compose up` that exited 0 — and fails fast with an actionable `BUNDLED_MATRIX_PORT_CONFLICT` naming the conflicting container/project. It also verifies the responding Synapse's `server_name` matches the provisioned homeserver before bootstrapping (`MATRIX_FOREIGN_SYNAPSE_ON_PORT`).

See the [v2.2.2 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.2.2) for the full commit list.

## [2.2.1] - 2026-05-11

Patch on top of v2.2.0 so downstream consumers can install this package directly from GitHub.

- Add a `prepare` script that runs `npm run build` when `dist/lib/` is missing, so `npm install github:ndee/sovereign-ai-node#vX.Y.Z` produces a fully built tree (the GitHub Release tarball ships sources only). Local checkouts with an existing `dist/` are skipped to avoid redundant rebuilds.

See the [v2.2.1 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.2.1) for the full commit list.

## [2.2.0] - 2026-05-11

Library-friendly distribution: the package now exposes its installer pipeline, API server building blocks, and supporting helpers as importable entry-points so downstream consumers can build on top of this codebase without reaching into deep internal paths.

- Build splits into binaries (flat under `dist/`) and library modules (under `dist/lib/`) via a new `tsup.config.ts`.
- `package.json` declares `files` and `exports` for `./installer`, `./api`, `./app`, `./system`, `./contracts`, plus passthrough access to `./public/setup-ui/*` wizard assets.
- Thin re-export barrels live under `src/lib/`. No runtime behavior changes; CLI/API binary paths are preserved.

See the [v2.2.0 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.2.0) for the full commit list.

## [2.1.0] - 2026-04-25

Installer refactor: `scripts/install.sh` is now a 207-line orchestrator that sources 13 topical libraries from `scripts/install/lib-*.sh` (down from a 3,883-line monolith). The release workflow concatenates the orchestrator + libraries via `scripts/install/build.sh` and uploads the bundled file as the GitHub Release asset.

**Breaking change for curl-pipe installs.** The README's install command now points at `https://github.com/ndee/sovereign-ai-node/releases/latest/download/install.sh`. The previous `https://raw.githubusercontent.com/ndee/sovereign-ai-node/main/scripts/install.sh` URL no longer works because the orchestrator on `main` cannot run via curl-pipe — it sources the libraries at runtime, and only one file is fetched. Any third-party scripts/automation pinned to the old URL must update.

Local-checkout installs (`sudo bash scripts/install.sh --source-dir "$(pwd)"`) continue to work unchanged.

See the [v2.1.0 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.1.0) for the full commit list.

## [2.0.0] - 2026-04-14

Bootstrap release formalizing the semantic versioning scheme for this project.
See the [v2.0.0 GitHub Release](https://github.com/ndee/sovereign-ai-node/releases/tag/v2.0.0)
for details.

[Unreleased]: https://github.com/ndee/sovereign-ai-node/compare/v2.3.10...HEAD
[2.3.10]: https://github.com/ndee/sovereign-ai-node/releases/tag/v2.3.10
[2.3.9]: https://github.com/ndee/sovereign-ai-node/releases/tag/v2.3.9
[2.2.1]: https://github.com/ndee/sovereign-ai-node/releases/tag/v2.2.1
[2.2.0]: https://github.com/ndee/sovereign-ai-node/releases/tag/v2.2.0
[2.1.0]: https://github.com/ndee/sovereign-ai-node/releases/tag/v2.1.0
[2.0.0]: https://github.com/ndee/sovereign-ai-node/releases/tag/v2.0.0

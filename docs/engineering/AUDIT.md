# Repository audit

**Scope:** existing checkout, architecture, authentication, Media Engine,
WhatsApp providers, configuration, CI, dependencies and available tests.
Pre-existing working-tree changes were preserved.

## Architecture map

| Component | Purpose | Important boundaries |
|---|---|---|
| `src/`, `public/` | React/Vite local-first editor, PWA, browser media and project UI. | The browser retains original assets locally; remote account API calls are separate from WhatsApp sessions. |
| `server/api.mjs`, `server/stores.mjs`, `prisma/` | Account sessions, projects/favorites and authenticated proxy for personal WhatsApp routes. | Cookie-authenticated user identity is the source for upstream `X-StickerWave-User`; service secret stays server-side. |
| `packages/contracts/` | Shared schemas and status/error contracts. | Changes need coordinated root, hosted and local gateway checks. |
| `apps/whatsapp-gateway/` | FFmpeg/FFprobe processing, SQLite jobs, central-bot legacy routes, hosted per-user sessions, Baileys provider and experimental sound protocol. | Long-running service, encrypted session storage and persistent volume required for linked sessions. |
| `apps/local-gateway/` | Optional per-user local `whatsapp-web.js`/Chromium gateway. | Not usable as a mobile-only web production dependency; no embedded native sound-sticker capability. |
| `qa/`, `qa/e2e/` | Unit, HTTP, media, browser, protocol and tiered tests. | Mocked transports and QR generation do not establish live message delivery. |
| `Dockerfile`, `docker-compose.yml`, `render.yaml`, `.github/workflows/ci.yml` | Container and deployment templates, Ubuntu CI. | Local Docker/Linux execution unavailable; deployment was not authorized. |

## Feature classification

| Feature | Classification | Evidence and remaining gap |
|---|---|---|
| Existing editor and browser Media Engine | Implemented and exercised | Browser suite covers import, edits, IndexedDB, WebP, WAV, MP4/WebM, EXIF, backups, microphone cleanup, offline routes and mobile viewport. Device-specific codec coverage is still variable. |
| Cloud FFmpeg conversion | Implemented and exercised locally | Gateway tests create and inspect WebP, Opus, MP4, GIF/video and `.wastickers` fixtures. Conversion is not proof of WhatsApp sticker delivery. |
| Local `whatsapp-web.js` connection | Implemented; QR path tested with real Chromium | Current 23-test suite reaches `QR_RECEIVED`/`WAITING_QR` with a real browser, without linking a phone. LocalAuth isolation and lifecycle tests pass. |
| Local conventional sticker send | Implemented with fallback | Tests exercise simulated send; native embedded sound is explicitly not supported by this provider. |
| Hosted authenticated user sessions | Partially implemented | Cookie-auth proxy, provider contract, session service, encrypted store and mocked two-user isolation tests exist. No two-account live test, production-like Linux run, distributed session lock or verified disaster recovery. |
| Sound-sticker media/protobuf | Implemented experimentally; live behavior unverified | Binary round-trips, validation and mocked relay pass. No WhatsApp spec guarantee or sender/recipient playback evidence. |
| OpenWA comparison | Research and synthetic PoC preparation available | Npm reports 5.15.0; official OpenWA docs describe `sendSticker` audio input. Current `--prepare` passed. No current live send. The project's H-DNH 1.1 license and sponsor attribution need legal/product review. |
| Multi-tenant isolation | Partial evidence | App API and hosted proxy tests use two synthetic users; gateway DB has unique account claims. Real linked accounts, concurrent processes and failover are not proven. |
| Production infrastructure | Configured, not validated | Docker image, Compose restrictions, persistent volume and Ubuntu CI workflow exist. No local Linux/Docker run; last recorded GitHub run failed with logs unavailable. |

## Security and reliability review

### Fixed in this work

- Public opt-in response/status no longer exposes the challenge code; HTTP
  confirmation is disabled, and WhatsApp-origin confirmation requires a
  verifiable sender phone.
- Administrative revocation now requires admin authentication.
- Production rejects missing, default, short or reused admin/session secrets.
- Production rejects the placeholder prefixes used by checked-in sample
  secrets; regression cases cover both `.env.example` values.
- App signup enforces an eight-character minimum; signup and login have
  per-process IP and identity rate limits with `Retry-After`.
- An offline bootstrap regression was fixed: when the authenticated API is
  unreachable, a cached non-secret user profile can restore local editor access.
  The cached profile does not authenticate any server request.
- Gateway shutdown now stops admitting new sticker jobs, aborts queued and
  processing work, drains active executions, then closes SQLite.
- Distribution-server tests now await their owned Prisma client's disconnect
  before deleting the temporary database; the root suite reproduced and then
  verified the fix for a Windows `EBUSY` cleanup race.
- The tiered harness loaded stale `dist/` output for the authorization-confirm
  regression; rebuilding made the expected 403 pass. Twelve remaining failures
  were old local-gateway configuration/download and export-fallback tests.
  Those scenarios now skip explicitly and are not counted as current hosted
  session evidence.

### Remaining risks / blockers

- Audits show 4 high findings in the root app dependency tree and 11 high plus
  5 moderate in the optional local gateway; hosted gateway reports 0. No
  critical findings were reported. Do not use `npm audit fix --force` without
  compatibility review.
- The rate limiter in the app process is not shared across Netlify instances.
  Configure and verify edge limits; use an authenticated session-based limit
  for the personal send path.
- Per-user WhatsApp sessions contain high-value credentials. Disk encryption
  is application-level AES-GCM; host-volume protection, backup key separation,
  rotation, retention and restore have not been exercised in Linux.
- Hosted session ownership/locking currently assumes one active gateway writer
  over its SQLite database and session volume. Do not horizontally scale it
  without a real atomic lease/locking design.
- Sound-sticker protocol is reverse-engineered and version-sensitive. No
  official public API for third-party sound sticker packs was found. Account
  rollout and recipient client versions may differ.
- OpenWA 5.15.0 uses an unofficial linked-device integration and has a
  nonstandard H-DNH 1.1 license; docs describe an irremovable Sticker Maker
  attribution and resource-heavy browser sessions. Do not adopt it without
  legal and capacity review.
- Linux/Docker smoke test, resource/load testing, real account isolation,
  recipient playback, favorite/forward behavior and production operations are
  not proven.

## Test evidence interpretation

The current suites cover source code, fixtures, mocks and browser rendering.
They establish no real WhatsApp protocol interoperability. See
`TEST_EVIDENCE.md` for commands and outcomes and
`REQUIREMENTS_TRACEABILITY.md` for requirement-by-requirement gaps.

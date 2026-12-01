# Current state

**Checked:** 2026-12-01 (local time)
**Readiness:** not production-ready; no deployment or real WhatsApp send was
performed in this continuation.

## Repository and product

StickerWave is an existing React/Vite/TypeScript local-first media editor, with
a Node/Prisma account API, a separate FFmpeg/SQLite WhatsApp gateway, shared
contracts, and an optional `whatsapp-web.js` local gateway. The current checkout
already contained many modified and untracked files before this continuation.
All have been preserved; nothing was committed.

The browser editor, local project storage, media import/export, audio/video
preview, and offline shell have automated coverage. The service can process
synthetic media with FFmpeg. These capabilities are distinct from sending a
native WhatsApp sound sticker.

## WhatsApp integration status

| Area | Current state | Evidence boundary |
|---|---|---|
| Local gateway | `apps/local-gateway` uses `whatsapp-web.js`, Puppeteer and `LocalAuth`; session token and directory isolation, teardown and configuration tests pass. | Current suite reaches a real Chromium QR event without scanning it. Conventional sticker/audio fallback is not a native sound sticker. |
| Hosted user API | The app authenticates a user cookie and proxies `/api/user/whatsapp/*` to a configured gateway using a server-only service secret and user ID. The gateway has a provider interface and Baileys implementation. | Web/API integration tests use a mock upstream. Two-user session isolation has not been proven with two real WhatsApp accounts or multiple production instances. |
| Hosted persistence | Baileys auth records are AES-256-GCM encrypted on disk; account ownership and send status are stored in SQLite. | Local unit/integration evidence only; Linux restore, key rotation, backups and crash recovery with real linked sessions remain unverified. |
| Native sound sticker | Experimental `envelope-134` and `sticker-26` protobuf encoders, WebP/Opus pipeline and capability gating exist. | Serialization and mock relay tests do not establish WhatsApp acceptance, recipient playback, forwarding or favorites. |
| OpenWA | `@open-wa/wa-automate` 5.15.0 is a useful external comparison and a protected PoC script exists. | `--prepare` was run with synthetic files. No `--send` was run; this checkout has no authorized paired sender/recipient accounts. |
| Legacy central bot | Kept separate behind `ENABLE_WA_BOT`; production defaults to disabled. | Not a substitute for individual authenticated sessions and not to be presented as a shared user number. |

## Security changes already made

The recipient opt-in flow no longer returns a challenge code as public API
data; a challenge is accepted only from a WhatsApp message with a verifiable
phone identity. Direct HTTP confirmation is disabled. Admin revocation now
requires authentication. Production rejects missing, default, weak or shared
admin/session secrets. App signup requires at least eight characters and
login/signup are rate-limited per process by IP and identity.

These are code-level mitigations, not a deployment perimeter: the app rate
limits are in-memory and need edge/distributed controls for horizontally scaled
or serverless production.

Production configuration now rejects the placeholder prefixes used by the
checked-in `.env.example` secrets, with regression cases for both values.
Gateway shutdown stops new sticker jobs, aborts queued/processing work, drains
active executions and only then closes WhatsApp and SQLite.
The distribution-server test helper also awaits its owned Prisma disconnect
before deleting test databases, eliminating a reproducible Windows `EBUSY`
cleanup race.

## Tooling and infrastructure

- Local validation: Windows 11 environment, Node 24.21.0, npm 11.19.0,
  FFmpeg/FFprobe 9.1; Playwright Chromium 151.0.7922.34 was installed for tests.
- Docker and WSL are not installed locally. Linux container smoke test was not
  run here.
- GitHub Actions has an Ubuntu workflow, but the latest recorded run
  (`45822871867`, commit `3d44af4`) failed and its retained job log/step details
  were unavailable through GitHub. It is not Linux pass evidence.
- Latest observed production dependency audit: root app 4 high, hosted gateway
  0, local gateway 11 high and 5 moderate, 0 critical. Automatic remediation
  was not applied because suggested changes require compatibility review.
- No deploy, QR scan, account link, real message, recipient confirmation, or
  conversation collection occurred.

## Latest continuation

The WhatsApp gateway build passed. Its full test suite passed 27/27 and its
focused security suite passed 2/2. The T2-F1-04 authorization E2E passed after
rebuilding `dist/`; the earlier 400 was caused by the harness loading stale
compiled output. Twelve tiered E2E cases for retired local-gateway
configuration/download and ExportDialog flows now skip with explicit reasons.
The complete rerun result is recorded in `TEST_EVIDENCE.md`.

## Source-of-truth order

Use this file and `AUDIT.md`, `REQUIREMENTS_TRACEABILITY.md`,
`TEST_EVIDENCE.md`, and `PRODUCTION_READINESS.md` for current status. Older
central-bot and local-gateway documents contain historical design context and
must not override current per-user session behavior.

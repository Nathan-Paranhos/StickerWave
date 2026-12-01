# StickerWave contributor handoff

## Read first

Before changing the WhatsApp integration, read:

1. `docs/engineering/CURRENT_STATE.md`
2. `docs/engineering/AUDIT.md`
3. `docs/engineering/REQUIREMENTS_TRACEABILITY.md`
4. `docs/engineering/PRODUCTION_READINESS.md`
5. `docs/engineering/TEST_EVIDENCE.md`
6. Relevant ADRs under `docs/adr/`

The root `README.md` and `docs/SDD.md` describe the product and its intended
boundaries; use the engineering documents for current implementation status.
Historical claims in older architecture/protocol documents are not live-test
evidence.

## Safety and product boundaries

- Preserve uncommitted changes. Inspect `git status --short` before editing;
  never reset, checkout, or clean unrelated work.
- Do not deploy or enable WhatsApp sending on a public instance without
  explicit authorization and completed production gates.
- Never print, store in logs, or paste QR contents, session credentials,
  phone numbers, chat contents, or uploaded media.
- A linked WhatsApp session is a high-value credential. Use only accounts
  whose owners explicitly consent to testing; unlink after a test.
- Keep `ENABLE_WA_BOT`, `ENABLE_WA_USER_SESSIONS`, and
  `ENABLE_EXPERIMENTAL_WA_SOUND_SEND` independent. All WhatsApp sending modes
  are disabled by default in production configuration.
- Do not label protobuf round-trips, mocks, browser QR generation, or a
  provider-returned message ID as proof of WhatsApp delivery or sound playback.
- Do not silently fall back from native sound stickers to a separate audio or
  video message. Report provider capability and ask for user consent.
- Use the user's approved accounts only; do not automate bulk messaging.

## Verification commands

Run the narrowest relevant tests, then update `docs/engineering/TEST_EVIDENCE.md`
with exact commands and observed outcomes:

```powershell
npm test
npm run build
npm run test:dist
npm run test:browser
npm --prefix apps/whatsapp-gateway run typecheck
npm --prefix apps/whatsapp-gateway test
npm --prefix apps/local-gateway run typecheck
npm --prefix apps/local-gateway test
node qa/e2e/run.mjs --harness-check
```

The browser suite uses the Playwright Chromium version in the lockfile. Install
that runtime with `npx playwright install chromium` only when it is missing.
The E2E harness can skip legacy milestones; list those skips explicitly.

## Current decisions

- The local editor and Media Engine work without a WhatsApp connection.
- Hosted per-user sessions are the intended web flow. The old central bot is
  separate and is not the product's shared sending number.
- The `whatsapp-web.js` local gateway remains an optional development/privacy
  tool and does not support native sound stickers.
- Baileys sound-sticker serialization is experimental and not homologated on a
  real WhatsApp recipient. See the research, traceability, and readiness docs.
- Do not add a provider, database, queue, or infrastructure service without a
  concrete requirement and a recorded decision.

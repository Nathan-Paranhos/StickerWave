# Handoff

## Current state

- Security fixes for recipient authorization, admin revocation, production
  placeholder secrets and app authentication throttling are in the working tree.
- Gateway shutdown now drains or aborts sticker jobs before closing SQLite;
  the T2-F1-04 authorization check passes against rebuilt gateway artifacts.
- A browser QA assertion was updated for the current personal WhatsApp page.
- Offline bootstrap now uses the cached non-secret user profile when the API
  request fails, restoring local editor access without authorizing server calls.
- Root suite passes 25/25, gateway 27/27, security 2/2, local gateway 23/23,
  browser QA and distribution build/tests pass. Tiered E2E passes 62, skips 54
  legacy cases and has zero failures; details are in `TEST_EVIDENCE.md`.
- The OpenWA synthetic `--prepare` mode passed. No authorized WhatsApp accounts
  were supplied and no real send was attempted.
- No commit or deployment was made. Existing user changes remain untouched.

## Exact next actions

1. Reconcile this audit with `README.md`, `docs/SDD.md`, the legacy architecture
   docs and ADRs so the old central-bot design is not presented as the current
   web flow.
2. Obtain explicit consent from two account owners, pair manually in the
   private operator environment, execute the OpenWA 5.15.0 and/or Baileys PoC,
   record receipt/playback/favorite/forward results, then unlink the device.
3. Resolve dependency advisories and obtain a passing Linux/Docker CI run.
   Do not deploy publicly until all production gates pass and the user
   explicitly authorizes it.

## Useful commands

```powershell
node qa/openwa-live-poc.mjs --prepare
node qa/e2e/run.mjs --harness-check
npm --prefix apps/whatsapp-gateway test
npm --prefix apps/local-gateway test
npm run test:browser
```

For `--send`, keep the two authorized phone numbers in the operator's private
shell environment and follow the pairing and recipient-verification procedure
in `SOUND_STICKER_RESEARCH.md`. Never include the QR, numbers, session files or
chat contents in this handoff.

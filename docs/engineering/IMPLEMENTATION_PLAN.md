# Implementation plan and release gates

The order is deliberate: prove the native sticker behavior before expanding
capacity or publishing infrastructure.

## P0 — Native-sticker proof (blocked on authorized people)

1. Obtain explicit consent from owners of two distinct test accounts. Keep
   numbers, QR and session credentials in the operator's private environment;
   never paste them into issues, chat or logs.
2. Run the existing OpenWA 5.15.0 probe/send script in an isolated temporary
   SDK/browser directory. For the send phase, pair only the authorized sender
   by scanning its QR manually on the owner's phone.
3. Test separate image+audio and video-with-original-audio compositions.
   Record SDK acceptance separately from recipient receipt and playback.
4. Confirm single-sticker rendering, play-on-tap, favorite and forwarding
   behavior on each intended WhatsApp client. Unlink the device afterwards.
5. If OpenWA fails or its license/attribution is unacceptable, run the same
   cases using the existing Baileys provider after unpairing the sender from
   OpenWA. Never run two providers concurrently for one account.
6. Update the research, ADR, compatibility report and traceability matrix with
   redacted observations. Do not mark the feature supported until recipient
   playback is observed.

## P1 — Close code and dependency risks

1. **Done:** Reject placeholder production secrets from checked-in examples
   and add regression coverage. Deployment must still provide unique random
   values.
2. Review each root/local-gateway high-severity dependency advisory and upgrade
   compatible direct/transitive packages without blind major downgrades.
   Rerun unit, browser, Chromium lifecycle and audit suites after each change.
3. Replace per-process auth throttling with provider/edge limits appropriate to
   Netlify and document the effective limit. Verify forwarded client-IP trust.
4. Surface sanitized diagnostics for personal session startup, sweep, send and
   credential restore failures without logging identifiers or credentials.

## P2 — Prove hosted multi-tenant operations

1. Run two separately authorized user accounts through the production-equivalent
   HTTPS/API/gateway path. Check QR, linked number ownership, jobs, receipts,
   files, unlink and restart recovery across both users.
2. Test same-owner concurrent connect/reconnect/unlink, two-owner account
   collisions, simultaneous sends, idempotency, revocation from the phone and
   gateway restart. Confirm no duplicate send after `UNKNOWN`.
3. Validate encrypted session backup/restore, key loss/rotation, deletion and
   retention in an isolated Linux environment. Keep the session key outside
   the data backup.
4. Define and measure per-user and total session capacity. Current OpenWA docs
   estimate approximately 1 GB per browser session; do not extrapolate without
   host measurements.

## P3 — Linux, release and operating readiness

1. Run the existing Ubuntu CI and Docker smoke test; resolve the latest failed
   remote run when logs or a new run are available. Local Docker/WSL is absent.
2. Execute CPU, memory, disk, timeout and cleanup tests in the production image
   with synthetic media and parallel users.
3. Document TLS, firewall/egress, edge rate limits, alert thresholds, backup,
   restore, rollback and incident response. Review data retention and account
   deletion.
4. Complete dependency/legal review for unofficial WhatsApp integrations and
   OpenWA's license. Publish consent, limitations and a revocation procedure.
5. Only after all gates pass, ask for explicit deployment authorization. Keep
   all WhatsApp sending flags disabled until the controlled rollout.

## Not in scope without new evidence

Do not add Kubernetes, Redis, a central shared WhatsApp number, message-history
sync, a public bot, a local companion requirement, or a fallback that silently
sends separate audio/video messages.

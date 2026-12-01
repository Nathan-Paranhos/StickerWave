import { useEffect, useRef, useState } from 'react';
import type { PersonalSendStatus, PersonalWhatsAppStatus } from '@stickerwave/contracts';
import { Link, useApp } from '../app/context';
import { Modal } from '../app/shared';
import { audioTracks, visualLayers, type Project, type StoredAsset } from '../core/project';
import { renderProjectMediaForGateway } from '../infrastructure/gateway';
import {
  getPersonalStickerReceipt, getPersonalWhatsAppStatus, PersonalWhatsAppError, sendPersonalSticker,
} from '../infrastructure/personal-whatsapp';
import { personalWhatsAppCopy } from './personal-whatsapp-copy';
import { usePreview } from './preview';

interface PendingSend { key: string; started: number }

function readPending(key: string): PendingSend | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null') as PendingSend | null;
    return value && /^[a-f0-9-]{36}$/.test(value.key) && Number.isFinite(value.started) ? value : null;
  } catch {
    return null;
  }
}

export function PersonalStickerSend({ project, assets, close, openExport }: {
  project: Project;
  assets: ReadonlyMap<string, StoredAsset>;
  close: () => void;
  openExport: () => void;
}) {
  const { locale, copy, user } = useApp();
  const labels = personalWhatsAppCopy[locale];
  const storageKey = `stickerwave:send:${user?.id}:${project.id}`;
  const [pending, setPending] = useState(() => readPending(storageKey));
  const [connection, setConnection] = useState<PersonalWhatsAppStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [recipient, setRecipient] = useState('');
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState<PersonalSendStatus | 'PREPARING' | null>(pending ? 'UNKNOWN' : null);
  const [error, setError] = useState('');
  const operation = useRef<AbortController | null>(null);
  const preview = usePreview(project, assets, () => setError(labels.renderFailed));
  const sound = audioTracks(project).length > 0;
  const hasVisual = visualLayers(project).some(layer => !project.hidden.includes(layer.id));
  const connected = connection?.status === 'CONNECTED';
  const compatible = sound ? connection?.capabilities.soundSticker === 'experimental' : connection?.capabilities.sticker;
  const busy = phase === 'PREPARING' || phase === 'PROCESSING' || phase === 'SENDING';

  useEffect(() => {
    const controller = new AbortController();
    void getPersonalWhatsAppStatus(controller.signal).then(setConnection, () => undefined).finally(() => {
      if (!controller.signal.aborted) setChecking(false);
    });
    return () => {
      controller.abort();
      operation.current?.abort();
    };
  }, []);

  function savePending(value: PendingSend | null) {
    setPending(value);
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(storageKey);
    } catch { /* Browser may disable storage. */ }
  }

  function accept(status: PersonalSendStatus) {
    setPhase(status);
    if (status === 'RELAYED' || status === 'FAILED') savePending(null);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operation.current || pending || !connected || !compatible || !hasVisual || !consent) return;
    const number = recipient.trim();
    if (!/^\+[1-9][0-9]{6,14}$/.test(number)) {
      setError(labels.invalid);
      return;
    }
    setError('');
    preview.halt();
    setPhase('PREPARING');
    const controller = new AbortController();
    operation.current = controller;
    let transmitted = false;
    try {
      const media = await renderProjectMediaForGateway(project, assets, controller.signal, { requireRenderedVisual: true });
      if (!media.visualBlob.size || (sound && !media.audioBlob)) {
        setError(labels.renderFailed);
        setPhase(null);
        return;
      }
      const form = new FormData();
      form.set('kind', sound ? 'sound' : 'sticker');
      form.set('recipient', number);
      form.set('visual', media.visualBlob, media.visualName);
      if (media.audioBlob && sound) form.set('audio', media.audioBlob, media.audioName ?? 'audio.wav');
      const attempt = { key: crypto.randomUUID(), started: Date.now() };
      savePending(attempt);
      transmitted = true;
      setPhase('PROCESSING');
      accept((await sendPersonalSticker(form, attempt.key, controller.signal)).status);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (transmitted && !(cause instanceof PersonalWhatsAppError && [400, 401, 403, 409, 413, 415, 422, 429, 503].includes(cause.status))) {
        setPhase('UNKNOWN');
      } else {
        savePending(null);
        setPhase(null);
        const status = cause instanceof PersonalWhatsAppError ? cause.status : null;
        setError(status === 413 ? labels.oversized : status === 429 ? labels.rateLimited
          : status === 400 ? labels.invalid : transmitted ? labels.actionFailed : labels.renderFailed);
      }
    } finally {
      operation.current = null;
    }
  }

  async function checkSend() {
    if (!pending || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setError('');
    try {
      accept((await getPersonalStickerReceipt(pending.key, controller.signal)).status);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof PersonalWhatsAppError && cause.status === 404 && Date.now() - pending.started > 120_000) {
        savePending(null);
        setPhase('FAILED');
      } else {
        setPhase('UNKNOWN');
      }
    } finally {
      operation.current = null;
    }
  }

  return <Modal title={copy.waSendButton} close={close} className="personal-wa-send">
    <div className="personal-wa-preview">
      <canvas width={512} height={512} ref={preview.canvas} aria-label={copy.preview} />
      <button type="button" className="button button-outline" onClick={() => void preview.play()}>
        {preview.playing ? copy.stop : copy.play}
      </button>
    </div>
    {checking && <p role="status">{labels.waiting}</p>}
    {!checking && !connected && <p><Link href="/whatsapp">{labels.connect}</Link></p>}
    {!hasVisual && <p>{labels.noVisual}</p>}
    {sound && connection && <p>{compatible ? labels.experimental : labels.unverified}</p>}
    {phase && <p role="status">{phase === 'PREPARING' ? labels.preparing : labels.sends[phase]}</p>}
    {error && <p role="alert">{error}</p>}
    {pending && !operation.current && <button className="button button-outline" onClick={() => void checkSend()}>{labels.checkSend}</button>}
    {connected && compatible && hasVisual && !pending && phase !== 'RELAYED' &&
      <form className="personal-wa-form" onSubmit={event => void submit(event)}>
        <label className="auth-field">{labels.recipient}
          <input type="tel" autoComplete="off" placeholder="+55" maxLength={16} required
            value={recipient} onChange={event => { setRecipient(event.currentTarget.value); setConsent(false); }} disabled={busy} />
        </label>
        <label className="personal-wa-consent">
          <input type="checkbox" checked={consent} onChange={event => setConsent(event.currentTarget.checked)} disabled={busy} />
          <span>{labels.recipientConsent}</span>
        </label>
        <button className="button button-green" disabled={busy || !consent}>{copy.waSendButton}</button>
      </form>}
    <button className="button button-outline" type="button" onClick={openExport}>{labels.export}</button>
  </Modal>;
}

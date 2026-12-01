import { useEffect, useState } from 'react';
import type { PersonalWhatsAppStatus } from '@stickerwave/contracts';
import { Link, useApp } from '../app/context';
import { Modal } from '../app/shared';
import { changePersonalWhatsApp, getPersonalWhatsAppStatus } from '../infrastructure/personal-whatsapp';
import { personalWhatsAppCopy } from './personal-whatsapp-copy';

export default function PersonalWhatsAppPage() {
  const { locale, copy } = useApp();
  const labels = personalWhatsAppCopy[locale];
  const [state, setState] = useState<PersonalWhatsAppStatus | null>(null);
  const [availability, setAvailability] = useState<'loading' | 'available' | 'unavailable'>('loading');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const status = state?.status;
  const qr = state?.qrExpiresAt && Date.parse(state.qrExpiresAt) > Date.now() ? state.qrCodeDataUrl : null;

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function refresh() {
      try {
        const next = await getPersonalWhatsAppStatus(controller.signal);
        if (controller.signal.aborted) return;
        setState(next);
        setAvailability('available');
      } catch {
        if (controller.signal.aborted) return;
        setState(null);
        setAvailability('unavailable');
      }
      timer = window.setTimeout(() => void refresh(), 3_000);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [busy]);

  async function change(action: 'connect' | 'unlink') {
    setBusy(true);
    setFailed(false);
    setConfirmUnlink(false);
    try {
      setState(await changePersonalWhatsApp(action));
      if (action === 'unlink') setConsent(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <section className="wrap page auth-page">
    <div className="auth-card">
      <h1>{labels.title}</h1>
      <p role="status">{state ? labels.states[state.status] : availability === 'loading' ? labels.waiting : labels.unavailable}</p>
      {failed && <p role="alert">{labels.actionFailed}</p>}
      {state && <>
        {qr && <div className="personal-wa-qr">
          <img width={240} height={240} src={qr} alt={labels.qr} />
          <p>{labels.scan}</p>
        </div>}
        {status !== 'CONNECTED' && status !== 'CONNECTING' && status !== 'RECONNECTING' && !qr
          && !state.linked && <label className="personal-wa-consent">
            <input type="checkbox" checked={consent} onChange={event => setConsent(event.currentTarget.checked)} />
            <span>{labels.consent}</span>
          </label>}
        <p>{state.capabilities.soundSticker === 'experimental' ? labels.experimental : labels.unverified}</p>
        <div className="button-row">
          {status !== 'CONNECTED' && status !== 'CONNECTING' && status !== 'RECONNECTING' && !qr &&
            <button className="button button-green" disabled={busy || (!state.linked && !consent)} onClick={() => void change('connect')}>
              {state.linked ? labels.reconnect : status === 'WAITING_QR' ? labels.refreshQr : labels.connect}
            </button>}
          {(state.linked || status === 'CONNECTED' || status === 'WAITING_QR' || status === 'CONNECTING' || status === 'RECONNECTING') &&
            <button className="button button-outline" disabled={busy} onClick={() => setConfirmUnlink(true)}>{labels.unlink}</button>}
          <Link className="button button-outline" href="/studio">{copy.studio}</Link>
        </div>
      </>}
    </div>
    {confirmUnlink && <Modal title={labels.unlink} close={() => setConfirmUnlink(false)}>
      <p>{labels.confirmUnlink}</p>
      <div className="button-row">
        <button className="button button-green" onClick={() => void change('unlink')}>{labels.unlink}</button>
        <button className="button button-outline" onClick={() => setConfirmUnlink(false)}>{labels.cancel}</button>
      </div>
    </Modal>}
  </section>;
}

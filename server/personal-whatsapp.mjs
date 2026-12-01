import { hashSessionToken, parseCookies, SESSION_COOKIE } from './auth.mjs';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const USER_ID = new RegExp(`^${UUID}$`, 'i');
const RECEIPT = new RegExp(`^receipts/${UUID}$`, 'i');
const PREFIX = '/api/user/whatsapp/';
const MAX_BYTES = 46 * 1024 * 1024;

function json(status, message) {
  return Response.json({ ok: false, message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function gatewayBase(env) {
  try {
    const url = new URL(env.WA_USER_GATEWAY_URL);
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
    const development = env.NODE_ENV !== 'production' && url.protocol === 'http:' && loopback;
    if ((url.protocol === 'https:' || development) && !url.username && !url.password
      && url.pathname === '/' && !url.search && !url.hash) return url;
  } catch {
    return null;
  }
  return null;
}

export function isPersonalWhatsAppPath(pathname) {
  return pathname.startsWith(PREFIX);
}

export async function handlePersonalWhatsApp({
  pathname, method, headers, body, store, sameOrigin, signal, env = process.env, fetchImpl = fetch,
}) {
  const action = pathname.slice(PREFIX.length);
  const read = method === 'GET' && (action === 'status' || RECEIPT.test(action));
  const write = method === 'POST' && ['connect', 'unlink', 'send'].includes(action);
  if (!read && !write) return json(404, 'Operação indisponível.');
  if (write && (!sameOrigin || headers.get('sec-fetch-site') === 'cross-site')) {
    return json(403, 'Origem não permitida.');
  }

  const token = parseCookies(headers.get('cookie'))[SESSION_COOKIE];
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return json(401, 'Entre na sua conta StickerWave.');
  const auth = await store.findSession(hashSessionToken(token));
  const userId = auth?.user?.id;
  if (!userId || !USER_ID.test(userId)) return json(401, 'Entre na sua conta StickerWave.');

  const base = gatewayBase(env);
  const secret = env.WA_USER_GATEWAY_SECRET?.trim();
  if (!base || !secret || secret.length < 32) return json(503, 'Conexão individual com WhatsApp indisponível.');
  const outgoing = {
    Authorization: `Bearer ${secret}`,
    'X-StickerWave-User': userId,
  };
  const timeout = AbortSignal.timeout(action === 'send' ? 105_000 : 20_000);
  const upstreamSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const init = { method, headers: outgoing, redirect: 'error', signal: upstreamSignal };
  let tooLarge = false;

  if (action === 'send') {
    const key = headers.get('idempotency-key') || '';
    const contentType = headers.get('content-type') || '';
    const length = headers.get('content-length');
    if (!USER_ID.test(key)) return json(400, 'Chave de envio inválida.');
    if (!/^multipart\/form-data\s*;/i.test(contentType) || !body) return json(415, 'Envie os arquivos em multipart/form-data.');
    if (length && Number(length) > MAX_BYTES) return json(413, 'Mídia acima do limite.');
    outgoing['Content-Type'] = contentType;
    outgoing['Idempotency-Key'] = key;
    let bytes = 0;
    init.duplex = 'half';
    init.body = body().pipeThrough(new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > MAX_BYTES) {
          tooLarge = true;
          controller.error(new Error('Upload limit exceeded.'));
        } else {
          controller.enqueue(chunk);
        }
      },
    }));
  }

  try {
    const response = await fetchImpl(new URL(`/internal/user-whatsapp/${action}`, base), init);
    if (!response.headers.get('content-type')?.startsWith('application/json')) {
      return json(502, 'Resposta inválida do serviço WhatsApp.');
    }
    const responseHeaders = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    const retry = response.headers.get('retry-after');
    if (retry) responseHeaders.set('Retry-After', retry);
    return new Response(await response.text(), { status: response.status, headers: responseHeaders });
  } catch {
    if (tooLarge) return json(413, 'Mídia acima do limite.');
    if (action === 'send') {
      return json(502, 'Resultado do envio indisponível. Verifique o estado antes de tentar novamente.');
    }
    return json(502, 'Serviço WhatsApp inacessível.');
  }
}

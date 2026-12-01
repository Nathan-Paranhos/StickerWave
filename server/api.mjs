import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Readable } from 'node:stream';
import {
  buildSessionCookie, hashPassword, hashSessionToken, newSessionToken,
  parseCookies, publicUser, SESSION_COOKIE, SESSION_TTL_SECONDS, verifyPassword,
} from './auth.mjs';
import { createPrismaStore, isDataStore } from './stores.mjs';
import { handlePersonalWhatsApp, isPersonalWhatsAppPath } from './personal-whatsapp.mjs';

const MAX_BODY_BYTES = 384 * 1024;
const AUTH_RATE_LIMITS = new Map();
const AUTH_WINDOWS = {
  login: { ip: { count: 60, ms: 15 * 60_000 }, identity: { count: 10, ms: 15 * 60_000 } },
  register: { ip: { count: 100, ms: 60 * 60_000 }, identity: { count: 3, ms: 60 * 60_000 } },
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOUND_ID_RE = /^[a-z0-9-]{1,64}$/;

const registerSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email().max(160),
  password: z.string().min(8).max(128),
  confirmPassword: z.string().optional(),
}).refine(data => data.confirmPassword === undefined || data.password === data.confirmPassword, {
  message: 'Password mismatch',
  path: ['confirmPassword'],
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(160),
  password: z.string().min(1).max(128),
});

const projectSaveSchema = z.object({
  expectedRevision: z.number().int().min(0).nullable(),
  project: z.object({
    id: z.string().regex(UUID_RE),
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    revision: z.number().int().min(0),
    name: z.string().trim().min(1).max(80),
    createdAt: z.string(),
    updatedAt: z.string(),
  }).passthrough(),
});

const favoriteSchema = z.object({ favorite: z.boolean() });
function isDisallowedGatewayHost(hostname) {
  const lower = hostname.toLowerCase();
  if (lower === '169.254.169.254' || lower === 'metadata.google.internal' || lower.endsWith('.internal')) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0)/.test(lower)) return true;
  return false;
}

function validatePublicGatewayUrl(raw, allowLocalHttp) {
  if (raw === null || raw === '') return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = allowLocalHttp && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (!isHttps && !isLocalHttp) return undefined;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!allowLocalHttp && (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.startsWith('127.') || hostname === '[::1]')) {
    return undefined;
  }
  if (isDisallowedGatewayHost(parsed.hostname)) return undefined;
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function readHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) ?? '';
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function jsonResponse(status, body, headers = {}) {
  const payload = JSON.stringify(body);
  return {
    status,
    payload,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  };
}

function consumeAuthLimit(key, limit, now = Date.now()) {
  const entry = AUTH_RATE_LIMITS.get(key);
  if (!entry || entry.resetAt <= now) {
    AUTH_RATE_LIMITS.set(key, { count: 1, resetAt: now + limit.ms });
    return 0;
  }
  if (entry.count >= limit.count) return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  entry.count += 1;
  return 0;
}

function checkAuthRateLimit(scope, clientIp, identity) {
  const limits = AUTH_WINDOWS[scope];
  const now = Date.now();
  for (const [key, entry] of AUTH_RATE_LIMITS) {
    if (entry.resetAt <= now) AUTH_RATE_LIMITS.delete(key);
  }
  if (AUTH_RATE_LIMITS.size > 10_000) {
    const oldest = [...AUTH_RATE_LIMITS.entries()]
      .sort((a, b) => a[1].resetAt - b[1].resetAt)
      .slice(0, AUTH_RATE_LIMITS.size - 10_000);
    for (const [key] of oldest) AUTH_RATE_LIMITS.delete(key);
  }

  const ipHash = createHash('sha256').update(clientIp || 'unknown').digest('hex');
  const retryAfterIp = consumeAuthLimit(`${scope}:ip:${ipHash}`, limits.ip, now);
  const retryAfterIdentity = identity
    ? consumeAuthLimit(`${scope}:identity:${createHash('sha256').update(identity).digest('hex')}`, limits.identity, now)
    : 0;
  return Math.max(retryAfterIp, retryAfterIdentity);
}

async function readNodeBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw Object.assign(new Error('Payload too large'), { status: 413 });
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
}

function parseJsonText(raw) {
  if (!raw.trim()) return {};
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) {
    throw Object.assign(new Error('Payload too large'), { status: 413 });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

function isSecureRequest(headers, requestUrl) {
  const proto = readHeader(headers, 'x-forwarded-proto');
  if (proto.split(',')[0].trim() === 'https') return true;
  return typeof requestUrl === 'string' && requestUrl.startsWith('https://');
}

function checkSameOrigin(headers, requestUrl) {
  const origin = readHeader(headers, 'origin');
  if (!origin) return true;
  let urlHost = '';
  if (typeof requestUrl === 'string' && /^https?:\/\//i.test(requestUrl)) {
    try { urlHost = new URL(requestUrl).host; } catch { /* ignore */ }
  }
  const host = readHeader(headers, 'x-forwarded-host') || readHeader(headers, 'host') || urlHost;
  if (!host) return false;
  try {
    return new URL(origin).host === host.split(',')[0].trim();
  } catch {
    return false;
  }
}

function normalizeApiPath(pathname) {
  if (pathname.startsWith('/.netlify/functions/api')) {
    const rest = pathname.slice('/.netlify/functions/api'.length);
    if (!rest || rest === '/') return '/';
    return rest === '/api' || rest.startsWith('/api/') ? rest : `/api${rest.startsWith('/') ? rest : `/${rest}`}`;
  }
  return pathname || '/';
}

async function createSessionCookie(store, userId, secure) {
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  await store.createSession({ tokenHash: hashSessionToken(token), userId, expiresAt });
  return buildSessionCookie(token, { secure });
}

export async function handleApiCore({ method = 'GET', pathname, headers, bodyText = '', requestUrl, store, clientIp = '' }) {
  const normalizedPath = normalizeApiPath(pathname);
  const secure = isSecureRequest(headers, requestUrl);

  if (method !== 'GET' && method !== 'HEAD' && !checkSameOrigin(headers, requestUrl)) {
    return jsonResponse(403, { error: 'Forbidden origin' });
  }

  try {
    if (normalizedPath === '/api/health' && method === 'GET') {
      await store.ping();
      return jsonResponse(200, { ok: true });
    }

    if (normalizedPath === '/api/gateway/config' && method === 'GET') {
      const gatewayUrl = validatePublicGatewayUrl((process.env.WHATSAPP_GATEWAY_URL || '').trim(), !secure) || null;
      return jsonResponse(200, {
        gatewayUrl,
        source: gatewayUrl ? 'env' : 'none',
      });
    }

    if (normalizedPath === '/api/gateway/config' && method === 'PUT') {
      return jsonResponse(403, {
        code: '7001',
        error: 'Gateway URL is managed by server environment configuration.',
      });
    }

    const cookies = parseCookies(readHeader(headers, 'cookie'));
    const token = cookies[SESSION_COOKIE];

    if (normalizedPath === '/api/auth/me' && method === 'GET') {
      const auth = token ? await store.findSession(hashSessionToken(token)) : null;
      return jsonResponse(200, { user: auth ? publicUser(auth.user) : null });
    }

    if (normalizedPath === '/api/auth/register' && method === 'POST') {
      const parsed = registerSchema.safeParse(parseJsonText(bodyText));
      if (!parsed.success) {
        const mismatch = parsed.error.issues.some(issue => issue.path.includes('confirmPassword'));
        return jsonResponse(400, { code: mismatch ? '7005' : '7002', error: mismatch ? 'Passwords do not match' : 'Invalid account details' });
      }
      const { name, email, password } = parsed.data;
      const retryAfter = checkAuthRateLimit('register', clientIp, email);
      if (retryAfter) {
        return jsonResponse(429, { code: '7006', error: 'Too many account creation attempts' }, { 'Retry-After': String(retryAfter) });
      }
      const passwordHash = await hashPassword(password);
      const outcome = await store.createUser({ name, email, passwordHash });
      if (outcome.conflict) {
        return jsonResponse(409, { code: '7003', error: 'Email already registered' });
      }
      const cookie = await createSessionCookie(store, outcome.user.id, secure);
      return jsonResponse(201, { user: publicUser(outcome.user) }, { 'Set-Cookie': cookie });
    }

    if (normalizedPath === '/api/auth/login' && method === 'POST') {
      const parsed = loginSchema.safeParse(parseJsonText(bodyText));
      if (!parsed.success) {
        return jsonResponse(400, { code: '7002', error: 'Invalid login format' });
      }
      const { email, password } = parsed.data;
      const retryAfter = checkAuthRateLimit('login', clientIp, email);
      if (retryAfter) {
        return jsonResponse(429, { code: '7006', error: 'Too many login attempts' }, { 'Retry-After': String(retryAfter) });
      }
      const user = await store.findUserByEmail(email);
      if (!user || !(await verifyPassword(password, user.passwordHash))) {
        return jsonResponse(401, { code: '7001', error: 'Invalid credentials' });
      }
      const cookie = await createSessionCookie(store, user.id, secure);
      return jsonResponse(200, { user: publicUser(user) }, { 'Set-Cookie': cookie });
    }

    if (normalizedPath === '/api/auth/logout' && method === 'POST') {
      if (token) await store.deleteSessionByHash(hashSessionToken(token));
      return jsonResponse(200, { ok: true }, { 'Set-Cookie': buildSessionCookie('', { secure, maxAge: 0 }) });
    }

    const auth = token ? await store.findSession(hashSessionToken(token)) : null;
    if (!auth) {
      return jsonResponse(401, { code: '7001', error: 'Authentication required' });
    }
    const userId = auth.user.id;

    if (normalizedPath === '/api/projects' && method === 'GET') {
      return jsonResponse(200, { projects: await store.listProjects(userId) });
    }

    if (normalizedPath === '/api/projects' && method === 'DELETE') {
      await store.deleteAllUserData(userId);
      return jsonResponse(200, { ok: true });
    }

    if (normalizedPath.startsWith('/api/projects/')) {
      const id = normalizedPath.slice('/api/projects/'.length);
      if (!UUID_RE.test(id)) {
        return jsonResponse(400, { code: '4002', error: 'Invalid project id' });
      }
      if (method === 'GET') {
        const project = await store.getProject(id, userId);
        return project ? jsonResponse(200, { project }) : jsonResponse(404, { error: 'Project not found' });
      }
      if (method === 'PUT') {
        const parsed = projectSaveSchema.safeParse(parseJsonText(bodyText));
        if (!parsed.success || parsed.data.project.id !== id) {
          const issues = parsed.success
            ? ['project.id:mismatch']
            : parsed.error.issues.map(issue => `${issue.path.join('.')}:${issue.code}`).slice(0, 8);
          console.warn('[StickerWave:API] project_put_invalid_payload', { code: '4002', projectId: id, issues });
          return jsonResponse(400, { code: '4002', error: 'Invalid project payload' });
        }
        const outcome = await store.upsertProject({
          id,
          userId,
          project: parsed.data.project,
          expectedRevision: parsed.data.expectedRevision,
        });
        if (outcome.status === 403) {
          console.warn('[StickerWave:API] project_put_forbidden', { projectId: id });
          return jsonResponse(403, { error: 'Forbidden' });
        }
        if (outcome.status === 409) {
          console.warn('[StickerWave:API] project_put_revision_conflict', {
            code: '4003',
            projectId: id,
            expectedRevision: parsed.data.expectedRevision ?? null,
          });
          return jsonResponse(409, { code: '4003', error: 'Revision conflict' });
        }
        return jsonResponse(200, { project: outcome.project });
      }
      if (method === 'DELETE') {
        await store.deleteProject(id, userId);
        return jsonResponse(200, { ok: true });
      }
    }

    if (normalizedPath === '/api/favorites' && method === 'GET') {
      return jsonResponse(200, { favorites: await store.listFavorites(userId) });
    }

    if (normalizedPath.startsWith('/api/favorites/') && method === 'PUT') {
      const soundId = decodeURIComponent(normalizedPath.slice('/api/favorites/'.length));
      if (!SOUND_ID_RE.test(soundId)) {
        return jsonResponse(400, { code: '4002', error: 'Invalid sound id' });
      }
      const parsed = favoriteSchema.safeParse(parseJsonText(bodyText));
      if (!parsed.success) {
        return jsonResponse(400, { code: '4002', error: 'Invalid payload' });
      }
      await store.setFavorite(userId, soundId, parsed.data.favorite);
      return jsonResponse(200, { favorite: parsed.data.favorite });
    }

    return jsonResponse(404, { error: 'Not found' });
  } catch (error) {
    const status = error?.status ?? 500;
    console.error('[StickerWave:API] unhandled_api_error', {
      status,
      method,
      path: normalizedPath.slice(0, 64),
      error: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse(status, { error: status >= 500 ? 'Internal server error' : error.message });
  }
}

export async function runGatewayKeepalive({
  env = process.env,
  fetchImpl = fetch,
  allowLocalHttp = false,
  timeoutMs = 12_000,
} = {}) {
  const rawUrl = (env?.WHATSAPP_GATEWAY_URL || '').trim();
  if (!rawUrl) {
    return { ok: true, skipped: true, reason: 'unconfigured' };
  }
  const cleanUrl = validatePublicGatewayUrl(rawUrl, allowLocalHttp);
  if (!cleanUrl) {
    return { ok: true, skipped: true, reason: 'invalid_gateway_url' };
  }
  const targetHost = new URL(cleanUrl).host;
  try {
    const res = await fetchImpl(`${cleanUrl}/health`, {
      method: 'GET',
      redirect: 'error',
      headers: { 'User-Agent': 'StickerWave-Keepalive/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: res.ok, skipped: false, status: res.status, targetHost };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      targetHost,
      error: err instanceof Error ? err.message : 'keepalive_request_failed',
    };
  }
}

export async function handleApiRequest(request, response, pathname, dbOrStore) {
  const store = isDataStore(dbOrStore) ? dbOrStore : createPrismaStore(dbOrStore);
  let res;
  try {
    if (isPersonalWhatsAppPath(pathname)) {
      const controller = new AbortController();
      const abort = () => { if (!response.writableEnded) controller.abort(); };
      response.on('close', abort);
      try {
        const result = await handlePersonalWhatsApp({
          method: request.method, pathname, headers: new Headers(request.headers), store,
          sameOrigin: checkSameOrigin(request.headers, request.url),
          body: () => Readable.toWeb(request), signal: controller.signal,
        });
        const payload = await result.text();
        if (!response.destroyed) response.writeHead(result.status, Object.fromEntries(result.headers)).end(payload);
      } finally {
        response.off('close', abort);
      }
      return;
    }
    const bodyText = request.method !== 'GET' && request.method !== 'HEAD' ? await readNodeBody(request) : '';
    res = await handleApiCore({
      method: request.method ?? 'GET',
      pathname,
      headers: request.headers,
      bodyText,
      requestUrl: request.url,
      store,
      clientIp: request.socket.remoteAddress ?? '',
    });
  } catch (error) {
    const status = error?.status ?? 500;
    console.error('[StickerWave:API] request_handler_error', {
      status,
      method: request.method ?? 'GET',
      path: String(pathname || '').slice(0, 64),
      error: error instanceof Error ? error.message : String(error),
    });
    res = jsonResponse(status, { error: status >= 500 ? 'Internal server error' : error.message });
  }
  response.writeHead(res.status, {
    ...res.headers,
    'Content-Length': Buffer.byteLength(res.payload),
  }).end(res.payload);
}

export async function handleWebApiRequest(request, dbOrStore) {
  const store = isDataStore(dbOrStore) ? dbOrStore : createPrismaStore(dbOrStore);
  const url = new URL(request.url);
  const pathname = decodeURIComponent(url.pathname);
  const normalizedPath = normalizeApiPath(pathname);
  if (isPersonalWhatsAppPath(normalizedPath)) {
    try {
      return await handlePersonalWhatsApp({
        method: request.method, pathname: normalizedPath, headers: request.headers, store,
        sameOrigin: checkSameOrigin(request.headers, request.url),
        body: request.body ? () => request.body : null, signal: request.signal,
      });
    } catch {
      return Response.json({ ok: false, message: 'Serviço indisponível.' }, {
        status: 503, headers: { 'Cache-Control': 'no-store' },
      });
    }
  }
  const bodyText = request.method !== 'GET' && request.method !== 'HEAD' ? await request.text() : '';
  const res = await handleApiCore({
    method: request.method,
    pathname,
    headers: request.headers,
    bodyText,
    requestUrl: request.url,
    store,
    clientIp: request.headers.get('x-nf-client-connection-ip') ?? '',
  });
  return new Response(res.payload, { status: res.status, headers: res.headers });
}

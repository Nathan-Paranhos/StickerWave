import assert from 'node:assert/strict';
import type { Page } from 'playwright';

export interface AuthUserSummary {
  id: string;
  name: string;
  email: string;
  createdAt?: string;
}

export interface ApiFetchOptions {
  method?: string;
  cookie?: string;
  body?: unknown;
  headers?: Record<string, string>;
  origin?: string;
}

export interface ApiFetchResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  json: T | null;
  text: string;
  cookie: string;
}

export function extractSessionCookie(headers: Headers): string {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawList = typeof getSetCookie === 'function' ? getSetCookie.call(headers) : [];
  const headerLines = rawList.length
    ? rawList
    : headers.get('set-cookie')
      ? [headers.get('set-cookie') as string]
      : [];

  for (const line of headerLines) {
    const first = line.split(';')[0]?.trim();
    if (first && first.startsWith('sw_session=')) return first;
  }
  return headerLines[0]?.split(';')[0]?.trim() ?? '';
}

export async function apiFetch<T = unknown>(
  baseUrl: string,
  path: string,
  options: ApiFetchOptions = {},
): Promise<ApiFetchResponse<T>> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const method = (options.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(options.headers ?? {}) };

  if (options.cookie) {
    headers.Cookie = options.cookie;
  }
  if (options.origin) {
    headers.Origin = options.origin;
  }

  let bodyInit: BodyInit | undefined;
  if (options.body !== undefined) {
    if (
      typeof options.body === 'string' ||
      options.body instanceof FormData ||
      options.body instanceof Uint8Array ||
      options.body instanceof ArrayBuffer ||
      options.body instanceof Blob
    ) {
      bodyInit = options.body as BodyInit;
    } else {
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
      bodyInit = JSON.stringify(options.body);
    }
  }

  const response = await fetch(`${cleanBase}${cleanPath}`, {
    method,
    headers,
    body: bodyInit,
  });

  const text = await response.text();
  let json: T | null = null;
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text) as T;
    } catch {
      json = null;
    }
  }

  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    json,
    text,
    cookie: extractSessionCookie(response.headers),
  };
}

export async function registerUserApi(
  baseUrl: string,
  credentials: { name: string; email: string; password: string; confirmPassword?: string },
): Promise<{
  user: AuthUserSummary;
  cookie: string;
  jar: { cookie: string; headers: { Cookie: string } };
}> {
  const res = await apiFetch<{ user?: AuthUserSummary; error?: string }>(
    baseUrl,
    '/api/auth/register',
    {
      method: 'POST',
      body: {
        name: credentials.name,
        email: credentials.email,
        password: credentials.password,
        confirmPassword: credentials.confirmPassword ?? credentials.password,
      },
    },
  );
  assert.equal(
    res.status,
    201,
    `Expected 201 from POST /api/auth/register, got ${res.status}: ${res.text}`,
  );
  const user = res.json?.user;
  if (!user?.id) {
    assert.fail(`Missing user in register response: ${res.text}`);
  }
  assert.match(res.cookie, /^sw_session=/, 'Missing sw_session cookie on register');
  return {
    user,
    cookie: res.cookie,
    jar: {
      cookie: res.cookie,
      headers: { Cookie: res.cookie },
    },
  };
}

export async function loginUserApi(
  baseUrl: string,
  credentials: { email: string; password: string },
): Promise<{ user: AuthUserSummary; cookie: string }> {
  const res = await apiFetch<{ user?: AuthUserSummary; error?: string }>(
    baseUrl,
    '/api/auth/login',
    {
      method: 'POST',
      body: {
        email: credentials.email,
        password: credentials.password,
      },
    },
  );
  assert.equal(
    res.status,
    200,
    `Expected 200 from POST /api/auth/login, got ${res.status}: ${res.text}`,
  );
  const user = res.json?.user;
  if (!user?.id) {
    assert.fail(`Missing user in login response: ${res.text}`);
  }
  assert.match(res.cookie, /^sw_session=/, 'Missing sw_session cookie on login');
  return {
    user,
    cookie: res.cookie,
  };
}

export function extractGatewayErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (typeof record.code === 'string' && record.code.length > 0) {
    return record.code;
  }
  const nested = record.error;
  if (nested && typeof nested === 'object') {
    const nestedCode = (nested as Record<string, unknown>).code;
    if (typeof nestedCode === 'string' && nestedCode.length > 0) {
      return nestedCode;
    }
  }
  return null;
}

export async function registerUserViaBrowser(
  page: Page,
  baseUrl: string,
  credentials: { name: string; email: string; password: string },
): Promise<void> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  await page.goto(`${cleanBase}/auth`);

  const registerTab = page
    .locator('.auth-mode-tabs')
    .getByRole('button', { name: /^(Criar conta grátis|Create free account)$/i });
  await registerTab.waitFor();
  await registerTab.click();

  await page.getByLabel(/^(Nome|Name)$/i).fill(credentials.name);
  await page.getByLabel(/^(E-mail|Email)$/i).fill(credentials.email);
  await page.getByLabel(/^(Senha|Password)$/i, { exact: true }).fill(credentials.password);
  await page
    .getByLabel(/^(Confirmar senha|Confirm password)$/i, { exact: true })
    .fill(credentials.password);

  await page.locator('form.auth-form button[type="submit"]').click();
  await page.waitForURL((url) => !new URL(url).pathname.startsWith('/auth'));
}

export async function loginUserViaBrowser(
  page: Page,
  baseUrl: string,
  credentials: { email: string; password: string },
): Promise<void> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  await page.goto(`${cleanBase}/auth`);

  const loginTab = page
    .locator('.auth-mode-tabs')
    .getByRole('button', { name: /^(Entrar|Sign in)$/i });
  await loginTab.waitFor();
  await loginTab.click();

  await page.getByLabel(/^(E-mail|Email)$/i).fill(credentials.email);
  await page.getByLabel(/^(Senha|Password)$/i, { exact: true }).fill(credentials.password);

  await page.locator('form.auth-form button[type="submit"]').click();
  await page.waitForURL((url) => !new URL(url).pathname.startsWith('/auth'));
}

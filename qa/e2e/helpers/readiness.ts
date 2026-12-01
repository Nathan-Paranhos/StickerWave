import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type MilestoneId = 'M1' | 'M2' | 'M3' | 'M4';

export interface SkipCapableTestContext {
  skip: (message?: string) => void;
  diagnostic?: (message: string) => void;
}

export interface LocalGatewayBuildProbe {
  built: boolean;
  packageDir: string;
  entrypoint: string | null;
  reason?: string;
}

export interface UserGatewayApiProbe {
  ready: boolean;
  status: number;
  body?: unknown;
  reason?: string;
}

export interface RedesignedWhatsappUiProbe {
  ready: boolean;
  hasLegacyAdminSecret: boolean;
  hasLegacyBotDisabledBlocker: boolean;
  hasPerUserControls: boolean;
  reason?: string;
}

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export function isHarnessCheckMode(): boolean {
  return process.env.E2E_MODE === 'harness-check';
}

export function requireMilestoneReady(
  t: SkipCapableTestContext,
  condition: boolean,
  milestone: MilestoneId,
  detail: string,
): boolean {
  if (condition) return true;
  const tag = `[PENDING_MILESTONE:${milestone}] ${detail}`;
  if (isHarnessCheckMode()) {
    t.diagnostic?.(tag);
    t.skip(tag);
    return false;
  }
  assert.ok(condition, `[STRICT:${milestone}] ${detail}`);
  return false;
}

export function probeLocalGatewayBuilt(repoRoot: string = DEFAULT_REPO_ROOT): LocalGatewayBuildProbe {
  const packageDir = resolve(repoRoot, 'apps', 'local-gateway');
  const pkgJsonPath = join(packageDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    return {
      built: false,
      packageDir,
      entrypoint: null,
      reason: `Missing ${pkgJsonPath}`,
    };
  }

  let pkg: { bin?: string | Record<string, string>; main?: string } = {};
  try {
    pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      bin?: string | Record<string, string>;
      main?: string;
    };
  } catch (err) {
    return {
      built: false,
      packageDir,
      entrypoint: null,
      reason: `Invalid package.json in ${packageDir}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const candidates: string[] = [];
  if (typeof pkg.bin === 'string') {
    candidates.push(pkg.bin);
  } else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const rel of Object.values(pkg.bin)) {
      if (typeof rel === 'string') candidates.push(rel);
    }
  }
  if (typeof pkg.main === 'string') candidates.push(pkg.main);
  candidates.push('dist/cli.js', 'dist/index.js', 'dist/server.js');

  for (const rel of candidates) {
    const abs = resolve(packageDir, rel);
    if (existsSync(abs) && rel.replace(/\\/g, '/').includes('dist/')) {
      return { built: true, packageDir, entrypoint: abs };
    }
  }

  const distDir = join(packageDir, 'dist');
  if (!existsSync(distDir)) {
    return {
      built: false,
      packageDir,
      entrypoint: null,
      reason: `Missing built dist/ directory in ${packageDir}`,
    };
  }

  for (const rel of candidates) {
    const abs = resolve(packageDir, rel);
    if (existsSync(abs)) {
      return { built: true, packageDir, entrypoint: abs };
    }
  }

  return {
    built: false,
    packageDir,
    entrypoint: null,
    reason: `No built entrypoint found in ${packageDir} (checked: ${candidates.join(', ')})`,
  };
}

export async function probeUserGatewayApi(
  baseUrl: string,
  cookie?: string,
): Promise<UserGatewayApiProbe> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  try {
    const headers: Record<string, string> = {};
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(`${cleanBase}/api/user/gateway`, { headers });
    const contentType = response.headers.get('content-type') || '';
    const text = await response.text();
    let body: unknown = text;
    if (contentType.includes('application/json')) {
      try {
        body = JSON.parse(text);
      } catch {
        // leave text
      }
    }
    const isJsonApi = contentType.includes('application/json');
    const ready = response.status !== 404 && isJsonApi && (response.status === 200 || response.status === 401);
    return {
      ready,
      status: response.status,
      body,
      reason: ready
        ? undefined
        : `GET /api/user/gateway returned status=${response.status} content-type=${contentType || 'none'}`,
    };
  } catch (err) {
    return {
      ready: false,
      status: 0,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function probeRedesignedWhatsappUi(
  pageOrHtml:
    | string
    | {
        content: () => Promise<string>;
        evaluate?: <T>(fn: () => T) => Promise<T>;
      },
): Promise<RedesignedWhatsappUiProbe> {
  let html = '';
  let visibleText = '';
  if (typeof pageOrHtml === 'string') {
    html = pageOrHtml;
    visibleText = pageOrHtml;
  } else {
    html = await pageOrHtml.content();
    if (typeof pageOrHtml.evaluate === 'function') {
      visibleText = await pageOrHtml.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    }
  }

  const combined = `${html}\n${visibleText}`;
  const hasLegacyAdminSecret = /GATEWAY_ADMIN_SECRET/i.test(combined);
  const hasLegacyBotDisabledBlocker = /ENABLE_WA_BOT\s*(desativado|disabled|off\s*\(cloud mode\))/i.test(
    combined,
  );
  const hasPerUserControls =
    /(sessionId|session_id|gatewayToken|GATEWAY_TOKEN|rotacionar|rotate|pareamento|pairing|baixar|\.json|\.env|gateway pessoal|personal gateway)/i.test(
      combined,
    );

  const ready = !hasLegacyAdminSecret && !hasLegacyBotDisabledBlocker && hasPerUserControls;
  const reasons: string[] = [];
  if (hasLegacyAdminSecret) reasons.push('Legacy GATEWAY_ADMIN_SECRET gate still present');
  if (hasLegacyBotDisabledBlocker) reasons.push('Legacy ENABLE_WA_BOT blocker still present');
  if (!hasPerUserControls) reasons.push('Per-user gateway configuration/pairing controls not detected');

  return {
    ready,
    hasLegacyAdminSecret,
    hasLegacyBotDisabledBlocker,
    hasPerUserControls,
    reason: reasons.length ? reasons.join('; ') : undefined,
  };
}

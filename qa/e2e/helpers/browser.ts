import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type LaunchOptions,
  type Page,
} from 'playwright';

export interface TrackedBrowserContext {
  context: BrowserContext;
  pageErrors: string[];
  consoleErrors: string[];
  cspViolations: string[];
  newPage: () => Promise<Page>;
  attachPage: (page: Page) => Page;
  assertZeroErrors: (options?: { includeConsoleErrors?: boolean }) => void;
  close: () => Promise<void>;
}

function findExecutableInChromiumDir(dirPath: string): string | null {
  const candidates = [
    join(dirPath, 'chrome-win64', 'chrome.exe'),
    join(dirPath, 'chrome-win', 'chrome.exe'),
    join(dirPath, 'chrome-linux64', 'chrome'),
    join(dirPath, 'chrome-linux', 'chrome'),
    join(dirPath, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    join(dirPath, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    join(dirPath, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
    join(dirPath, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findLatestMsPlaywrightChromium(cacheRoot: string): string | null {
  if (!existsSync(cacheRoot)) return null;
  let entries: string[] = [];
  try {
    entries = readdirSync(cacheRoot);
  } catch {
    return null;
  }

  const chromiumDirs = entries
    .map((name) => {
      const match = /^chromium-(\d+)$/.exec(name);
      return match ? { name, rev: Number(match[1]) } : null;
    })
    .filter((item): item is { name: string; rev: number } => item !== null)
    .sort((a, b) => b.rev - a.rev);

  for (const entry of chromiumDirs) {
    const found = findExecutableInChromiumDir(join(cacheRoot, entry.name));
    if (found) return found;
  }
  return null;
}

function findPuppeteerCacheChrome(cacheRoot: string): string | null {
  if (!existsSync(cacheRoot)) return null;
  let entries: string[] = [];
  try {
    entries = readdirSync(cacheRoot);
  } catch {
    return null;
  }

  const sorted = [...entries].sort().reverse();
  for (const entry of sorted) {
    const base = join(cacheRoot, entry);
    const direct = findExecutableInChromiumDir(base);
    if (direct) return direct;
    try {
      for (const nested of readdirSync(base)) {
        const nestedMatch = findExecutableInChromiumDir(join(base, nested));
        if (nestedMatch) return nestedMatch;
      }
    } catch {
      // ignore non-directory
    }
  }
  return null;
}

export function discoverChromiumPath(): string {
  const searched: string[] = [];

  // 1. Explicit QA_CHROMIUM_PATH
  const explicit = process.env.QA_CHROMIUM_PATH?.trim();
  if (explicit) {
    searched.push(`QA_CHROMIUM_PATH=${explicit}`);
    if (!existsSync(explicit)) {
      throw new Error(`QA_CHROMIUM_PATH is set to "${explicit}" but that file does not exist.`);
    }
    return explicit;
  }

  // 2. Playwright default executablePath() (only if present on disk)
  try {
    const pwDefault = chromium.executablePath();
    if (pwDefault) {
      searched.push(`playwright.chromium.executablePath()=${pwDefault}`);
      if (existsSync(pwDefault)) return pwDefault;
    }
  } catch {
    // ignore
  }

  // 3. Latest chromium-* directory under ms-playwright cache
  const msPlaywrightRoot =
    process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ms-playwright')
      : join(homedir(), '.cache', 'ms-playwright');
  searched.push(`ms-playwright=${msPlaywrightRoot}`);
  const fromMsPlaywright = findLatestMsPlaywrightChromium(msPlaywrightRoot);
  if (fromMsPlaywright) return fromMsPlaywright;

  // 4. System Chrome / Edge / Puppeteer cache
  const systemCandidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          join(
            process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
            'Google',
            'Chrome',
            'Application',
            'chrome.exe',
          ),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
          ];

  for (const candidate of systemCandidates) {
    searched.push(candidate);
    if (existsSync(candidate)) return candidate;
  }

  const puppeteerCache = join(homedir(), '.cache', 'puppeteer', 'chrome');
  searched.push(`puppeteer=${puppeteerCache}`);
  const fromPuppeteer = findPuppeteerCacheChrome(puppeteerCache);
  if (fromPuppeteer) return fromPuppeteer;

  throw new Error(`Unable to locate Chromium/Chrome executable. Searched:\n- ${searched.join('\n- ')}`);
}

export async function launchE2EBrowser(
  options: LaunchOptions & { headed?: boolean } = {},
): Promise<Browser> {
  const { headed, args: customArgs, executablePath, headless, ...rest } = options;
  const resolvedExecutable = executablePath ?? discoverChromiumPath();
  const isHeaded = headed ?? process.env.E2E_HEADED === '1';
  const defaultArgs = [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--enable-unsafe-swiftshader',
  ];

  return chromium.launch({
    ...rest,
    executablePath: resolvedExecutable,
    headless: headless ?? !isHeaded,
    args: [...defaultArgs, ...(customArgs ?? [])],
  });
}

export async function createTrackedContext(
  browser: Browser,
  options: BrowserContextOptions = {},
): Promise<TrackedBrowserContext> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    ...options,
  });

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const cspViolations: string[] = [];
  const attached = new WeakSet<Page>();

  const attachPage = (page: Page): Page => {
    if (attached.has(page)) return page;
    attached.add(page);
    page.setDefaultTimeout(20_000);
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        consoleErrors.push(text);
        if (/content security policy|csp|private network/i.test(text)) {
          cspViolations.push(text);
        }
      }
    });
    return page;
  };

  context.on('page', attachPage);
  for (const existing of context.pages()) {
    attachPage(existing);
  }

  return {
    context,
    pageErrors,
    consoleErrors,
    cspViolations,
    async newPage() {
      const page = await context.newPage();
      return attachPage(page);
    },
    attachPage,
    assertZeroErrors(opts = {}) {
      assert.deepEqual(pageErrors, [], 'Expected zero uncaught pageerror events');
      assert.deepEqual(cspViolations, [], 'Expected zero CSP/PNA console violations');
      if (opts.includeConsoleErrors) {
        assert.deepEqual(consoleErrors, [], 'Expected zero console.error messages');
      }
    },
    async close() {
      await context.close();
    },
  };
}

export async function runAxeAudit(
  page: Page,
  options: { tags?: string[]; label?: string; disableRules?: string[] } = {},
) {
  let builder = new AxeBuilder({
    page: page as unknown as ConstructorParameters<typeof AxeBuilder>[0]['page'],
  }).withTags(
    options.tags ?? ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
  );
  if (options.disableRules?.length) {
    builder = builder.disableRules(options.disableRules);
  }
  const report = await builder.analyze();
  const simplified = report.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    description: v.description,
    elements: v.nodes.map((n) => n.target),
  }));
  assert.deepEqual(simplified, [], options.label ?? 'Axe WCAG AA accessibility audit');
  return report;
}

export async function assertNoHorizontalOverflow(page: Page, label = 'No horizontal overflow'): Promise<void> {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    dims.scrollWidth <= dims.innerWidth,
    `${label}: scrollWidth (${dims.scrollWidth}) > innerWidth (${dims.innerWidth})`,
  );
}

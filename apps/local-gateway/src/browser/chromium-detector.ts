import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';

export type ChromiumSource =
  | 'explicit-override'
  | 'puppeteer-bundled'
  | 'system-browser'
  | 'playwright-cache'
  | 'none';

export interface ChromiumDetectionResult {
  ready: boolean;
  executablePath: string | null;
  source: ChromiumSource;
  checkedPaths: string[];
  reason: string | null;
}

export interface ChromiumDetectorDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fileExists?: (targetPath: string) => boolean;
  readDir?: (dirPath: string) => string[];
  puppeteerExecutablePath?: () => string | null | undefined;
}

function defaultFileExists(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function defaultReadDir(dirPath: string): string[] {
  try {
    return fs.readdirSync(dirPath);
  } catch {
    return [];
  }
}

function getSystemBrowserCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    const p = path.win32;
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || '';
    const candidates = [
      p.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      p.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      localAppData ? p.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      p.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      p.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      p.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      localAppData ? p.join(localAppData, 'Chromium', 'Application', 'chrome.exe') : '',
    ];
    return candidates.filter(Boolean);
  }

  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }

  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
  ];
}

function getPlaywrightCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  readDir: (dirPath: string) => string[],
): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const roots = [
    env.PLAYWRIGHT_BROWSERS_PATH,
    platform === 'win32' && env.LOCALAPPDATA ? p.join(env.LOCALAPPDATA, 'ms-playwright') : '',
    p.join(homeDir, '.cache', 'ms-playwright'),
    platform === 'darwin' ? p.join(homeDir, 'Library', 'Caches', 'ms-playwright') : '',
  ].filter((root): root is string => Boolean(root));

  const out: string[] = [];
  for (const root of roots) {
    const entries = readDir(root)
      .filter((name) => name.startsWith('chromium-') || name.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse();
    for (const entry of entries) {
      if (platform === 'win32') {
        out.push(
          p.join(root, entry, 'chrome-win64', 'chrome.exe'),
          p.join(root, entry, 'chrome-win', 'chrome.exe'),
          p.join(root, entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
        );
      } else if (platform === 'darwin') {
        out.push(
          p.join(root, entry, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          p.join(root, entry, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        );
      } else {
        out.push(
          p.join(root, entry, 'chrome-linux', 'chrome'),
          p.join(root, entry, 'chrome-linux64', 'chrome'),
          p.join(root, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        );
      }
    }
  }
  return out;
}

export function detectChromiumExecutable(
  explicitOverridePath: string | null = null,
  deps: ChromiumDetectorDeps = {},
): ChromiumDetectionResult {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? os.homedir();
  const fileExists = deps.fileExists ?? defaultFileExists;
  const readDir = deps.readDir ?? defaultReadDir;
  const getPuppeteerExe =
    deps.puppeteerExecutablePath ??
    (() => {
      try {
        return puppeteer.executablePath();
      } catch {
        return null;
      }
    });

  const checkedPaths: string[] = [];
  const override = (
    explicitOverridePath ||
    env.PUPPETEER_EXECUTABLE_PATH ||
    env.CHROME_EXECUTABLE_PATH ||
    ''
  ).trim();

  if (override) {
    checkedPaths.push(override);
    if (fileExists(override)) {
      return {
        ready: true,
        executablePath: override,
        source: 'explicit-override',
        checkedPaths,
        reason: null,
      };
    }
    return {
      ready: false,
      executablePath: null,
      source: 'explicit-override',
      checkedPaths,
      reason: `Executável Chromium/Chrome explícito não encontrado em: ${override}`,
    };
  }

  const puppeteerPath = getPuppeteerExe();
  if (puppeteerPath) {
    checkedPaths.push(puppeteerPath);
    if (fileExists(puppeteerPath)) {
      return {
        ready: true,
        executablePath: puppeteerPath,
        source: 'puppeteer-bundled',
        checkedPaths,
        reason: null,
      };
    }
  }

  for (const candidate of getSystemBrowserCandidates(platform, env)) {
    checkedPaths.push(candidate);
    if (fileExists(candidate)) {
      return {
        ready: true,
        executablePath: candidate,
        source: 'system-browser',
        checkedPaths,
        reason: null,
      };
    }
  }

  for (const candidate of getPlaywrightCandidates(platform, env, homeDir, readDir)) {
    checkedPaths.push(candidate);
    if (fileExists(candidate)) {
      return {
        ready: true,
        executablePath: candidate,
        source: 'playwright-cache',
        checkedPaths,
        reason: null,
      };
    }
  }

  return {
    ready: false,
    executablePath: null,
    source: 'none',
    checkedPaths,
    reason:
      'Nenhum executável Chromium/Chrome/Edge foi encontrado. Instale o Google Chrome ou defina PUPPETEER_EXECUTABLE_PATH.',
  };
}

export function buildPuppeteerLaunchOptions(params: {
  executablePath: string;
  headless: boolean;
  noSandbox: boolean;
}) {
  const args = [
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
  ];

  if (params.noSandbox) {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }

  return {
    executablePath: params.executablePath,
    headless: params.headless,
    args,
  };
}

/**
 * Removes stale Chromium singleton lock files inside a LocalAuth session directory
 * before launching Puppeteer so abrupt crashes do not leave permanent profile lockouts.
 */
export function clearStaleChromiumLocks(sessionUserDataDir: string): string[] {
  const removed: string[] = [];
  if (!fs.existsSync(sessionUserDataDir)) return removed;
  for (const lockName of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
    const lockPath = path.join(sessionUserDataDir, lockName);
    if (fs.existsSync(lockPath)) {
      try {
        fs.rmSync(lockPath, { force: true });
        removed.push(lockName);
      } catch {
        // Ignore if held by an active process; Puppeteer launch will report the true lock error
      }
    }
  }
  return removed;
}

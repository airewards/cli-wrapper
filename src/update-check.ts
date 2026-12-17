import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const UPDATE_STATE_FILE = join(homedir(), '.airewards', 'update.json');
const REGISTRY_URL = 'https://registry.npmjs.org/@airewards%2fcli-wrapper/latest';
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1_000;

interface UpdateState {
  enabled?: boolean;
  lastCheckAt?: number;
}

export function compareVersions(left: string, right: string): number {
  const a = left
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const b = right
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length, 3); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function readUpdateState(): UpdateState {
  try {
    const value: unknown = JSON.parse(readFileSync(UPDATE_STATE_FILE, 'utf8'));
    if (typeof value === 'object' && value !== null) return value as UpdateState;
  } catch {
    // Missing, unreadable, or malformed state should never block the CLI.
  }
  return {};
}

export function writeUpdateState(state: UpdateState): void {
  try {
    mkdirSync(join(homedir(), '.airewards'), { recursive: true, mode: 0o700 });
    writeFileSync(UPDATE_STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // Update preferences are best effort; CLI commands must remain usable.
  }
}

export async function checkForCliUpdate(
  currentVersion: string,
  options: {
    manual?: boolean;
    now?: number;
    state?: UpdateState;
    fetcher?: typeof fetch;
    output?: (message: string) => void;
    saveState?: (state: UpdateState) => void;
    installer?: (version: string) => Promise<boolean>;
  } = {},
): Promise<'disabled' | 'throttled' | 'current' | 'updated' | 'update-failed' | 'offline'> {
  const now = options.now ?? Date.now();
  const state = options.state ?? readUpdateState();
  if (state.enabled === false && !options.manual) return 'disabled';
  if (!options.manual && now - (state.lastCheckAt ?? 0) < UPDATE_CHECK_INTERVAL_MS) {
    return 'throttled';
  }

  const save = options.saveState ?? writeUpdateState;
  // Record attempts too, so offline launches do not repeatedly wait on npm.
  save({ ...state, lastCheckAt: now });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2_500);
  try {
    const response = await (options.fetcher ?? fetch)(REGISTRY_URL, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      if (options.manual)
        options.output?.(`Could not check the AIRewards CLI version (HTTP ${response.status}).\n`);
      return 'offline';
    }
    const body: unknown = await response.json();
    if (
      typeof body !== 'object' ||
      body === null ||
      !('version' in body) ||
      typeof body.version !== 'string' ||
      !/^\d+\.\d+\.\d+$/.test(body.version)
    ) {
      return 'offline';
    }
    if (compareVersions(body.version, currentVersion) <= 0) {
      if (options.manual) options.output?.(`AIRewards CLI v${currentVersion} is up to date.\n`);
      return 'current';
    }
    const installed = await (options.installer ?? installCliVersion)(body.version);
    if (!installed) {
      options.output?.(`AIRewards CLI update to v${body.version} failed; keeping v${currentVersion}.\n`);
      return 'update-failed';
    }
    options.output?.(`AIRewards CLI updated to v${body.version}. Restart the command to use it.\n`);
    return 'updated';
  } catch {
    if (options.manual)
      options.output?.('Could not reach npm to check the AIRewards CLI version.\n');
    return 'offline';
  } finally {
    clearTimeout(timeout);
  }
}

function installCliVersion(version: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('npm', ['install', '--global', `@airewards/cli-wrapper@${version}`], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const timeout = setTimeout(() => child.kill(), 120_000);
    child.once('error', () => {
      clearTimeout(timeout);
      resolve(false);
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      resolve(code === 0);
    });
  });
}

export function setCliUpdateChecksEnabled(enabled: boolean): void {
  writeUpdateState({ ...readUpdateState(), enabled });
}

export function getUpdateRegistryUrl(): string {
  return REGISTRY_URL;
}

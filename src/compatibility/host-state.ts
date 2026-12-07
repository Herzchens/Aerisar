// Installer-side cleanup of settings Aerisar wrote outside the resources directory.
// Without live authorization every read and write stays inside the fixture.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyStartupMode, locateHost, readOwnedTarget } from '../main/startup.ts';
import { assertNotLiveDiscordPath } from './path-guards.ts';

export type QuickStartCleanup =
  | 'restored-or-not-owned'
  | 'restore-failed'
  | 'skipped-unknown-channel'
  | 'skipped-no-live-authorization';

type Env = Readonly<Record<string, string | undefined>>;

function userConfigDir(env: Env): string | undefined {
  if (process.platform === 'win32') {
    return env['APPDATA'];
  }
  return process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : (env['XDG_CONFIG_HOME'] ?? path.join(os.homedir(), '.config'));
}

// Resolves links through the nearest existing ancestor.
function canonical(target: string): string {
  const missing: string[] = [];
  let current = path.resolve(target);
  while (!fs.existsSync(current) && path.dirname(current) !== current) {
    missing.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return path.join(fs.realpathSync(current), ...missing);
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(canonical(root), canonical(target));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function restoreQuickStart(options: {
  readonly resourcesDir: string;
  readonly allowLive: boolean;
  readonly appData: string | undefined;
  readonly env: Env;
}): QuickStartCleanup {
  const { allowLive, resourcesDir } = options;
  const appData = options.appData ?? (allowLive ? userConfigDir(options.env) : undefined);
  if (appData === undefined) {
    return 'skipped-no-live-authorization';
  }
  const host = locateHost({ resourcesDir, appData, env: allowLive ? options.env : {} });
  if (host === null) {
    return 'skipped-unknown-channel';
  }
  if (!allowLive) {
    // A fixture is the directory holding the resources directory; nothing outside it.
    const fixture = path.dirname(path.resolve(resourcesDir));
    const owned = readOwnedTarget(host.markerFile);
    const paths = [host.markerFile, host.discordSettingsFile, ...(owned === null ? [] : [owned])];
    const confined = paths.every(
      (file) => isInside(fixture, file) && assertNotLiveDiscordPath(file).ok,
    );
    if (!confined) {
      return 'skipped-no-live-authorization';
    }
  }
  return applyStartupMode({ mode: 'standard', ...host }) === 'restore-failed'
    ? 'restore-failed'
    : 'restored-or-not-owned';
}

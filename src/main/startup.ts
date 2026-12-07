// Quick Start uses the stock splash screen's own fail-open deadline
// (`DESKTOP_TTI_UPDATE_CHECK_DEADLINE_MS`, observed in host 1.0.9271). Update checks still
// run; the client only stops waiting on a failing check after the deadline.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { StartupMode } from '../config/modes.ts';

export const QUICK_START_KEY = 'DESKTOP_TTI_UPDATE_CHECK_DEADLINE_MS';
export const QUICK_START_DEADLINE_MS = 5000;

export type StartupOutcome =
  | 'standard'
  | 'quick-start'
  | 'user-managed'
  | 'skip-updater-blocked'
  | 'settings-unreadable'
  | 'unsafe-path'
  | 'restore-failed';

export interface HostLocation {
  readonly channel: string;
  readonly hostVersion: string | null;
  readonly discordSettingsFile: string;
  readonly stateDir: string;
  readonly markerFile: string;
}

const CHANNELS = new Set(['stable', 'ptb', 'canary', 'development']);

export function readBuildInfo(resourcesDir: string): {
  channel: string | null;
  version: string | null;
} {
  let info: { releaseChannel?: unknown; version?: unknown } = {};
  try {
    const file = path.join(resourcesDir, 'build_info.json');
    info = (JSON.parse(fs.readFileSync(file, 'utf8')) as typeof info | null) ?? {};
  } catch {
    // An unidentified host: both values stay null.
  }
  const channel = info.releaseChannel;
  return {
    channel: typeof channel === 'string' && CHANNELS.has(channel) ? channel : null,
    version: typeof info.version === 'string' ? info.version : null,
  };
}

/** Where the host keeps its settings. Null when the channel is unknown: never guess it. */
export function locateHost(options: {
  readonly resourcesDir: string;
  readonly appData: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): HostLocation | null {
  const { channel, version } = readBuildInfo(options.resourcesDir);
  if (channel === null) {
    return null;
  }
  const settingsRoot = options.env['DISCORD_USER_DATA_DIR'] ?? options.appData;
  const stateDir = path.join(options.appData, 'Aerisar', channel);
  return {
    channel,
    hostVersion: version,
    discordSettingsFile: path.join(
      settingsRoot,
      `discord${channel === 'stable' ? '' : channel}`,
      'settings.json',
    ),
    stateDir,
    markerFile: path.join(stateDir, 'quick-start.owned'),
  };
}

// True when the path or any ancestor of it is a symbolic link or junction. A redirected profile
// directory is therefore refused too.
function isLinked(file: string): boolean {
  let current = path.resolve(file);
  for (;;) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        return true;
      }
    } catch (cause: unknown) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw cause;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

// The configuration root holds the channel directory. Aerisar never creates it.
function hasConfigRoot(settingsFile: string): boolean {
  return (
    fs
      .statSync(path.dirname(path.dirname(settingsFile)), { throwIfNoEntry: false })
      ?.isDirectory() === true
  );
}

// Exclusive creation under an unpredictable name: staging never follows a planted link.
function writeAtomic(file: string, content: string): void {
  const temp = `${file}.${randomUUID()}.aerisar-tmp`;
  fs.writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' });
  try {
    fs.renameSync(temp, file);
  } catch (cause: unknown) {
    fs.rmSync(temp, { force: true });
    throw cause;
  }
}

// The marker is user-writable data, so it may only name a Discord settings file.
function isSettingsTarget(target: string): boolean {
  return (
    path.isAbsolute(target) &&
    path.basename(target) === 'settings.json' &&
    /^discord(?:ptb|canary|development)?$/.test(path.basename(path.dirname(target)))
  );
}

/** The settings file the marker says Aerisar wrote, or null when it owns nothing. */
export function readOwnedTarget(markerFile: string): string | null {
  try {
    if (isLinked(markerFile)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(markerFile, 'utf8')) as { target?: unknown } | null;
    return typeof parsed?.target === 'string' && isSettingsTarget(parsed.target)
      ? parsed.target
      : null;
  } catch {
    return null;
  }
}

/** Null when the file exists but cannot be understood; it is then never overwritten. */
function readSettings(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (cause: unknown) {
    return (cause as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

// Removes the key from the file the marker names. The marker survives any failure.
function restoreOwned(markerFile: string, target: string): boolean {
  try {
    const settings = isLinked(target) ? null : readSettings(target);
    if (settings === null) {
      return false;
    }
    if (settings[QUICK_START_KEY] === QUICK_START_DEADLINE_MS) {
      delete settings[QUICK_START_KEY];
      writeAtomic(target, JSON.stringify(settings, null, 2));
    }
    fs.rmSync(markerFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function applyStartupMode(options: {
  readonly mode: StartupMode;
  readonly discordSettingsFile: string;
  readonly markerFile: string;
}): StartupOutcome {
  const { mode, markerFile } = options;
  const file = path.resolve(options.discordSettingsFile);
  const wanted = mode === 'quick-start';
  let target = readOwnedTarget(markerFile);

  // Ownership is bound to this run's configuration root: a marker naming any other file is
  // kept, and nothing is written.
  if (target !== null && target !== file) {
    return 'restore-failed';
  }
  if (target !== null && !wanted) {
    if (!restoreOwned(markerFile, target)) {
      return 'restore-failed';
    }
    target = null;
  }
  if (!wanted) {
    return mode === 'skip-updater' ? 'skip-updater-blocked' : 'standard';
  }

  if (
    !path.isAbsolute(options.discordSettingsFile) ||
    !isSettingsTarget(file) ||
    isLinked(file) ||
    isLinked(markerFile) ||
    !hasConfigRoot(file)
  ) {
    return 'unsafe-path';
  }
  const settings = readSettings(file);
  if (settings === null) {
    return 'settings-unreadable';
  }
  if (QUICK_START_KEY in settings) {
    if (target === null) {
      return 'user-managed';
    }
    if (settings[QUICK_START_KEY] !== QUICK_START_DEADLINE_MS) {
      // The user changed the value after we set it; it is theirs now.
      fs.rmSync(markerFile, { force: true });
      return 'user-managed';
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(markerFile), { recursive: true });
  writeAtomic(markerFile, JSON.stringify({ target: file }));
  writeAtomic(
    file,
    JSON.stringify({ ...settings, [QUICK_START_KEY]: QUICK_START_DEADLINE_MS }, null, 2),
  );
  return 'quick-start';
}

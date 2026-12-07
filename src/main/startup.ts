// Quick Start uses the stock splash screen's own fail-open deadline
// (`DESKTOP_TTI_UPDATE_CHECK_DEADLINE_MS`, observed in host 1.0.9271). Update checks still
// run; the client only stops waiting on a failing check after the deadline.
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

function writeAtomic(file: string, value: unknown): void {
  const temp = `${file}.aerisar-tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

/** The settings file the marker says Aerisar wrote, or null when it owns nothing. */
export function readOwnedTarget(markerFile: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerFile, 'utf8')) as { target?: unknown } | null;
    return typeof parsed?.target === 'string' && path.isAbsolute(parsed.target)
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
    const settings = readSettings(target);
    if (settings === null) {
      return false;
    }
    if (settings[QUICK_START_KEY] === QUICK_START_DEADLINE_MS) {
      delete settings[QUICK_START_KEY];
      writeAtomic(target, settings);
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

  if (target !== null && (!wanted || target !== file)) {
    if (!restoreOwned(markerFile, target)) {
      return 'restore-failed';
    }
    target = null;
  }
  if (!wanted) {
    return mode === 'skip-updater' ? 'skip-updater-blocked' : 'standard';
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
  fs.writeFileSync(markerFile, JSON.stringify({ target: file }), 'utf8');
  writeAtomic(file, { ...settings, [QUICK_START_KEY]: QUICK_START_DEADLINE_MS });
  return 'quick-start';
}

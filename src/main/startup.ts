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
  | 'settings-unreadable';

function writeAtomic(file: string, value: unknown): void {
  const temp = `${file}.aerisar-tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

export function applyStartupMode(options: {
  readonly mode: StartupMode;
  readonly discordSettingsFile: string;
  readonly markerFile: string;
}): StartupOutcome {
  const { mode, discordSettingsFile, markerFile } = options;
  const wanted = mode === 'quick-start';
  const owned = fs.existsSync(markerFile);
  const idle: StartupOutcome = mode === 'skip-updater' ? 'skip-updater-blocked' : 'standard';
  if (!wanted && !owned) {
    return idle;
  }

  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(discordSettingsFile, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return 'settings-unreadable';
    }
    settings = parsed as Record<string, unknown>;
  } catch (cause: unknown) {
    // Never overwrite a settings file we cannot read.
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      return 'settings-unreadable';
    }
  }

  if (!wanted) {
    if (settings[QUICK_START_KEY] === QUICK_START_DEADLINE_MS) {
      delete settings[QUICK_START_KEY];
      writeAtomic(discordSettingsFile, settings);
    }
    fs.rmSync(markerFile, { force: true });
    return idle;
  }

  if (!owned && QUICK_START_KEY in settings) {
    return 'user-managed';
  }
  fs.mkdirSync(path.dirname(discordSettingsFile), { recursive: true });
  fs.mkdirSync(path.dirname(markerFile), { recursive: true });
  fs.writeFileSync(markerFile, QUICK_START_KEY, 'utf8');
  writeAtomic(discordSettingsFile, { ...settings, [QUICK_START_KEY]: QUICK_START_DEADLINE_MS });
  return 'quick-start';
}

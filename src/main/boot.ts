// Delegates to the preserved stock archive. Aerisar failing must never stop Discord.
import path from 'node:path';
import {
  delegateToStockTarget,
  resolveStockTargetWithFallbacksSync,
} from '../bootstrap/delegation.ts';
import { RingBufferLogger } from '../logging/logger.ts';
import type { ElectronApi } from './electron-api.ts';
import { trackElectron } from './rollback.ts';
import { startAerisar, type RuntimeOptions } from './runtime.ts';
import { applyStartupMode, locateHost } from './startup.ts';
import { installSettingsUi } from './ui.ts';

export function boot(
  options: RuntimeOptions & {
    readonly loadEntry: (entry: string) => unknown;
    readonly setMainModuleFilename: (filename: string) => void;
  },
): boolean {
  const { electron, archiveRoot } = options;
  const logger = new RingBufferLogger({ capacity: 32 });
  const target = resolveStockTargetWithFallbacksSync({
    resourcesDir: path.dirname(archiveRoot),
    currentAsarPath: archiveRoot,
  });
  if (!target.ok) {
    reportBroken(electron, target.error.message);
    return false;
  }

  let tracked: { electron: ElectronApi; dispose: () => void } | null = null;
  try {
    tracked = trackElectron(electron);
    // Keeps app.name, and everything derived from it, identical to stock. The resolver
    // only accepts a stock archive whose package name is "discord".
    electron.app.setName('discord');
    const runtime = startAerisar({ ...options, electron: tracked.electron });
    installSettingsUi({ electron: tracked.electron, archiveRoot, argv: options.argv, runtime });
    runtime.applyStartup();
  } catch (cause: unknown) {
    process.stderr.write(`[Aerisar] disabled for this launch: ${String(cause)}\n`);
    disable(tracked, options);
  }

  const delegated = delegateToStockTarget(
    target.value,
    {
      ...(electron.app.setAppPath === undefined
        ? {}
        : { setAppPath: (value) => electron.app.setAppPath?.(value) }),
      setMainModuleFilename: options.setMainModuleFilename,
      loadEntry: options.loadEntry,
    },
    logger,
  );
  if (!delegated.ok) {
    reportBroken(electron, delegated.error.causeMessage ?? delegated.error.message);
  }
  return delegated.ok;
}

function incomplete(what: string): void {
  process.stderr.write(`[Aerisar] cleanup incomplete: ${what}\n`);
}

// Removes the hooks installed so far and withdraws Aerisar's own Quick Start setting.
// Each part runs regardless of the other, and neither may stop delegation.
function disable(tracked: { dispose: () => void } | null, options: RuntimeOptions): void {
  try {
    tracked?.dispose();
  } catch (cause: unknown) {
    incomplete(String(cause));
  }
  try {
    const host = locateHost({
      resourcesDir: path.dirname(options.archiveRoot),
      appData: options.electron.app.getPath('appData'),
      env: options.env,
    });
    if (host !== null && applyStartupMode({ mode: 'standard', ...host }) === 'restore-failed') {
      incomplete('Quick Start setting was not restored');
    }
  } catch (cause: unknown) {
    incomplete(String(cause));
  }
}

function reportBroken(electron: ElectronApi, reason: string): void {
  electron.dialog.showErrorBox(
    'Aerisar could not start Discord',
    `${reason}\n\nRestore aerisar-stock.asar over the archive Aerisar replaced, or reinstall Discord.`,
  );
  electron.app.quit();
}

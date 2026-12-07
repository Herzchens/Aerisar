// Delegates to the preserved stock archive. Aerisar failing must never stop Discord.
import path from 'node:path';
import {
  delegateToStockTarget,
  resolveStockTargetWithFallbacksSync,
} from '../bootstrap/delegation.ts';
import { RingBufferLogger } from '../logging/logger.ts';
import type { ElectronApi } from './electron-api.ts';
import { startAerisar, type RuntimeOptions } from './runtime.ts';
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

  try {
    // Keeps app.name, and everything derived from it, identical to stock. The resolver
    // only accepts a stock archive whose package name is "discord".
    electron.app.setName('discord');
    const runtime = startAerisar(options);
    installSettingsUi({ electron, archiveRoot, argv: options.argv, runtime });
  } catch (cause: unknown) {
    process.stderr.write(`[Aerisar] disabled for this launch: ${String(cause)}\n`);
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

function reportBroken(electron: ElectronApi, reason: string): void {
  electron.dialog.showErrorBox(
    'Aerisar could not start Discord',
    `${reason}\n\nRestore aerisar-stock.asar over the archive Aerisar replaced, or reinstall Discord.`,
  );
  electron.app.quit();
}

// Trusted local settings window, compact Control Center and tray entries. Only the two
// windows created here may call the settings IPC channel.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PERFORMANCE_MODES,
  PRIVACY_MODES,
  STARTUP_MODES,
  WORKLOAD_PROFILES,
  type PerformanceMode,
  type PresetSelection,
} from '../config/modes.ts';
import type { ElectronApi, MenuTemplateItem, WindowLike } from './electron-api.ts';
import type { AerisarRuntime } from './runtime.ts';

export const UI_CHANNEL = 'aerisar:ui';

type View = 'full' | 'compact';

function pick<T extends string>(choices: readonly T[], value: unknown): T {
  const found = choices.find((choice) => choice === value);
  if (found === undefined) {
    throw new Error('Rejected settings value');
  }
  return found;
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new Error('Rejected settings value');
  }
  return value;
}

function check(result: { ok: true } | { ok: false; error: { message: string } }): void {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
}

export function handleUiAction(runtime: AerisarRuntime, action: unknown, value: unknown): unknown {
  const { controller, store } = runtime;
  const presets: readonly PresetSelection[] = store.getDraft().ramAltmanUnlocked
    ? [...PERFORMANCE_MODES, 'ram-altman']
    : PERFORMANCE_MODES;
  const detent = (): PerformanceMode => pick(PERFORMANCE_MODES, value);
  switch (action) {
    case 'snapshot':
      break;
    case 'select':
      check(controller.selectPreset(pick(presets, value)));
      break;
    case 'drag-begin':
      check(controller.beginPresetDrag(detent()));
      break;
    case 'drag-move':
      check(controller.movePresetDrag(detent()));
      break;
    case 'drag-end':
      check(controller.endPresetDrag(detent()));
      break;
    case 'drag-cancel':
      controller.cancelPresetDrag();
      break;
    case 'leave-selector':
      controller.leavePresetSelector();
      break;
    case 'override': {
      const [id, choice] = Array.isArray(value) ? (value as unknown[]) : [];
      if (typeof id !== 'string') {
        throw new Error('Rejected settings value');
      }
      check(controller.setOverride(id, pick(['inherit', 'enabled', 'disabled'], choice)));
      break;
    }
    case 'startup':
      check(store.updateDraft({ startupMode: pick(STARTUP_MODES, value) }));
      break;
    case 'privacy':
      check(store.updateDraft({ privacyMode: pick(PRIVACY_MODES, value) }));
      break;
    case 'workload':
      check(store.updateDraft({ workloadProfile: pick(WORKLOAD_PROFILES, value) }));
      break;
    case 'experimental':
      check(store.updateDraft({ allowExperimental: flag(value) }));
      break;
    case 'safe-mode':
      check(store.updateDraft({ safeMode: flag(value) }));
      break;
    case 'reset':
      check(controller.resetPreset());
      break;
    case 'reset-altman':
      check(controller.resetRamAltman());
      break;
    case 'apply':
      check(controller.apply());
      break;
    case 'cancel':
      controller.cancel();
      break;
    default:
      throw new Error('Unknown settings action');
  }
  return {
    settings: controller.snapshot(),
    host: runtime.status(),
    capabilities: runtime.capabilities(),
    governor: runtime.governor(),
    stateDir: runtime.stateDir,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function installSettingsUi(options: {
  readonly electron: ElectronApi;
  readonly archiveRoot: string;
  readonly argv: readonly string[];
  readonly runtime: AerisarRuntime;
}): { open: (view: View) => void } {
  const { electron, archiveRoot, runtime } = options;
  const windows = new Map<View, WindowLike>();
  const page = path.join(archiveRoot, 'settings.html');
  const pageUrl = pathToFileURL(page).href.toLowerCase();
  const boundsFile = path.join(runtime.stateDir, 'control-center.json');

  const savedPosition = (width: number, height: number): { x?: number; y?: number } => {
    try {
      const { x, y } = JSON.parse(fs.readFileSync(boundsFile, 'utf8')) as { x: number; y: number };
      if (!Number.isInteger(x) || !Number.isInteger(y) || electron.screen === undefined) {
        return {};
      }
      const area = electron.screen.getDisplayMatching({ x, y, width, height }).workArea;
      return {
        x: clamp(x, area.x, area.x + area.width - width),
        y: clamp(y, area.y, area.y + area.height - height),
      };
    } catch {
      return {};
    }
  };

  const open = (view: View): void => {
    const existing = windows.get(view);
    if (existing !== undefined && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return;
    }
    const compact = view === 'compact';
    const width = compact ? 360 : 900;
    const height = compact ? 460 : 640;
    // No `title` option: Vencord rewrites the preload of titled windows that have one.
    const window = new electron.BrowserWindow({
      width,
      height,
      ...(compact
        ? { alwaysOnTop: true, maximizable: false, ...savedPosition(width, height) }
        : {}),
      autoHideMenuBar: true,
      backgroundColor: '#1e1f22',
      webPreferences: {
        preload: path.join(archiveRoot, 'ui-preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    windows.set(view, window);
    window.webContents.on('will-navigate', ((event: { preventDefault(): void }) => {
      event.preventDefault();
    }) as (...args: never[]) => void);
    window.on('closed', () => {
      windows.delete(view);
      // Closing discards pending edits.
      runtime.controller.cancel();
    });
    if (compact) {
      window.on('moved', () => {
        const { x, y } = window.getBounds();
        fs.mkdirSync(runtime.stateDir, { recursive: true });
        fs.writeFileSync(boundsFile, JSON.stringify({ x, y }), 'utf8');
      });
    }
    void window.loadFile(page, { query: { view } }).catch((cause: unknown) => {
      runtime.logger.error('ui', 'Settings window failed to load', { cause });
    });
  };

  electron.ipcMain.handle(UI_CHANNEL, (event, action, value) => {
    const url = (event.senderFrame?.url ?? '').split('?')[0]?.toLowerCase();
    const known = [...windows.values()].some(
      (window) => !window.isDestroyed() && window.webContents.id === event.sender.id,
    );
    if (!known || url !== pageUrl || event.senderFrame?.parent) {
      throw new Error('Unauthorized sender');
    }
    switch (action) {
      case 'open':
        open(pick(['full', 'compact'], value));
        return null;
      case 'restart':
        electron.app.relaunch();
        electron.app.quit();
        return null;
      case 'clear-crash-loop':
        return runtime.clearCrashLoop();
      case 'alloc-start':
        return runtime.allocations.start();
      case 'alloc-stop':
        return runtime.allocations.stop();
      case 'sample':
        return runtime.collectDiagnostics();
      case 'export':
        return runtime.exportDiagnostics();
      default:
        return handleUiAction(runtime, action, value);
    }
  });

  const commit = (patch: Parameters<AerisarRuntime['store']['updateDraft']>[0]): void => {
    // Tray choices are explicit single actions and never carry unapplied window edits.
    runtime.controller.cancel();
    if (runtime.store.updateDraft(patch).ok) {
      runtime.controller.apply();
    }
  };

  const trayItem = (): MenuTemplateItem => ({
    id: 'aerisar',
    label: 'Aerisar',
    submenu: [
      { label: 'Settings', click: () => open('full') },
      { label: 'Control Center', click: () => open('compact') },
      {
        label: 'Performance mode',
        submenu: PERFORMANCE_MODES.map((mode) => ({
          label: `${mode.charAt(0).toUpperCase()}${mode.slice(1)}`,
          type: 'radio',
          checked: runtime.store.getCommitted().selectedPreset === mode,
          click: () => commit({ selectedPreset: mode }),
        })),
      },
      {
        label: 'Safe Mode (applies on restart)',
        type: 'checkbox',
        checked: runtime.store.getCommitted().safeMode,
        click: () => commit({ safeMode: !runtime.store.getCommitted().safeMode }),
      },
      {
        label: 'Restart Discord…',
        click: () => {
          const answer = electron.dialog.showMessageBoxSync?.({
            type: 'question',
            message: 'Restart Discord now?',
            buttons: ['Restart', 'Cancel'],
            cancelId: 1,
          });
          if (answer === 0) {
            electron.app.relaunch();
            electron.app.quit();
          }
        },
      },
    ],
  });

  // Discord's tray menu (host 1.0.9271) starts with a disabled application-name header and
  // ends with quit. Other menus pass through; the caller's template is never modified.
  const build = electron.Menu.buildFromTemplate;
  electron.Menu.buildFromTemplate = function (this: unknown, template: MenuTemplateItem[]) {
    const header = template[0];
    const isTray =
      header?.enabled === false &&
      (header.label ?? '').startsWith('Discord') &&
      template.at(-1)?.role === 'quit' &&
      !template.some((item) => item.id === 'aerisar');
    if (!isTray) {
      return build.call(this, template);
    }
    const separator = template.findIndex((item) => item.type === 'separator');
    const at = separator === -1 ? template.length - 1 : separator;
    return build.call(this, template.toSpliced(at, 0, trayItem()));
  };

  const requested = (argv: readonly string[]): void => {
    if (argv.includes('--aerisar-settings')) {
      void electron.app.whenReady().then(() => open('full'));
    }
  };
  electron.app.on('second-instance', ((_event: unknown, argv: string[]) => {
    requested(argv);
  }) as (...args: never[]) => void);
  requested(options.argv);

  return { open };
}

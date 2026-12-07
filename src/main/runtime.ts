// Composes configuration, policy and host integrations around stock startup. Nothing here
// may delay or prevent delegation: the caller treats a throw as "Aerisar disabled".
import fs from 'node:fs';
import path from 'node:path';
import { CrashLoopGuard } from '../compatibility/crash-loop.ts';
import { PolicyExecutionCoordinator } from '../config/coordinator.ts';
import { loadConfigStoreFromFile } from '../config/persistence.ts';
import { ConfigStore } from '../config/store.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  type RuntimeCapabilities,
  type SupportedPlatform,
} from '../contracts/runtime.ts';
import { DiagnosticsCollector } from '../diagnostics/collector.ts';
import { exportSanitizedDiagnosticsReport } from '../diagnostics/exporter.ts';
import { ResourceGovernor, type WorkloadState } from '../governor/activity.ts';
import { RingBufferLogger } from '../logging/logger.ts';
import { createPhase1BuiltinTweaks } from '../registry/builtin-tweaks.ts';
import { TweakRegistry } from '../registry/registry.ts';
import { SettingsController } from '../settings/controller.ts';
import type { ElectronApi, WindowLike } from './electron-api.ts';
import { persistToNewerHost } from './persist.ts';
import { installTelemetryFilter } from './privacy.ts';
import { applyStartupMode, type StartupOutcome } from './startup.ts';

const DISCORD_ORIGIN = /^https:\/\/(?:(?:ptb|canary)\.)?discord\.com\//;

export interface RuntimeOptions {
  readonly electron: ElectronApi;
  /** The directory Aerisar runs from (its own app.asar). */
  readonly archiveRoot: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: SupportedPlatform;
  readonly electronVersion: string | null;
}

export interface HostStatus {
  readonly safeModeReasons: readonly string[];
  readonly startup: StartupOutcome;
  readonly privacy: 'stock' | 'filtering' | 'provided-by-vencord';
  readonly opt001: string;
  readonly persistence: string;
}

export interface AerisarRuntime {
  readonly stateDir: string;
  readonly logger: RingBufferLogger;
  readonly store: ConfigStore;
  readonly controller: SettingsController;
  readonly capabilities: () => RuntimeCapabilities;
  readonly status: () => HostStatus;
  readonly governor: () => { state: WorkloadState; reason: string };
  readonly collectDiagnostics: () => Promise<unknown>;
  readonly exportDiagnostics: () => string;
  /** User-initiated only. Takes effect on the next start. */
  readonly clearCrashLoop: () => Promise<boolean>;
}

function readJson(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function vencordBlocksAnalytics(appData: string): boolean {
  const settings = readJson(path.join(appData, 'Vencord', 'settings', 'settings.json'));
  const plugins = settings['plugins'] as { NoTrack?: { disableAnalytics?: unknown } } | undefined;
  return plugins?.NoTrack?.disableAnalytics !== false;
}

export function startAerisar(options: RuntimeOptions): AerisarRuntime {
  const { electron, archiveRoot } = options;
  const { app } = electron;
  const logger = new RingBufferLogger({ capacity: 256, minLevel: 'info' });
  const resourcesDir = path.dirname(archiveRoot);
  const buildInfo = readJson(path.join(resourcesDir, 'build_info.json'));
  const rawChannel = buildInfo['releaseChannel'];
  const channel =
    typeof rawChannel === 'string' && /^[a-z]+$/.test(rawChannel) ? rawChannel : 'stable';
  const hostVersion = typeof buildInfo['version'] === 'string' ? buildInfo['version'] : null;
  const appData = app.getPath('appData');
  const stateDir = path.join(appData, 'Aerisar', channel);
  const combined = path.basename(archiveRoot) === '_app.asar';

  const safeModeReasons: string[] = [];
  if (options.argv.includes('--aerisar-safe-mode')) {
    safeModeReasons.push('Started with --aerisar-safe-mode');
  }
  if (options.env['AERISAR_SAFE_MODE'] === '1') {
    safeModeReasons.push('AERISAR_SAFE_MODE=1');
  }
  const supportedHosts = readJson(path.join(archiveRoot, 'aerisar-manifest.json'))[
    'supportedDiscordHosts'
  ];
  if (
    hostVersion === null ||
    !Array.isArray(supportedHosts) ||
    !supportedHosts.includes(hostVersion)
  ) {
    safeModeReasons.push(`Host ${hostVersion ?? 'unknown'} is not in the supported list`);
  }

  const crashGuard = new CrashLoopGuard({ stateDir });
  const attempt = crashGuard.recordBootAttemptSync();
  if (!attempt.ok) {
    safeModeReasons.push('Crash-loop state unavailable');
  } else if (attempt.value.safeModeActive) {
    safeModeReasons.push(attempt.value.reason ?? 'Crash loop detected');
  }

  const loaded = loadConfigStoreFromFile({ filePath: path.join(stateDir, 'config.json') });
  const store = loaded.ok ? loaded.value.store : ConfigStore.createDefault();
  if (!loaded.ok) {
    safeModeReasons.push('Configuration unavailable');
  }
  const config = store.getCommitted();
  if (config.safeMode) {
    safeModeReasons.push('Safe Mode enabled in settings');
  }
  const safeMode = safeModeReasons.length > 0;

  let capabilities: RuntimeCapabilities = {
    platform: options.platform,
    runtimeRole: 'electron-main',
    topology: combined ? 'combined' : 'aerisar',
    hostVersion,
    electronVersion: options.electronVersion,
    gpuHardwareAccelerated: null,
    webgl2Available: null,
    vencordDetected: combined,
  };

  const registryResult = TweakRegistry.create(createPhase1BuiltinTweaks());
  if (!registryResult.ok) {
    throw new Error(registryResult.error.message);
  }
  const registry = registryResult.value;
  const coordinator = new PolicyExecutionCoordinator({
    store,
    registry,
    capabilities,
    logger,
    protectedActivities: DEFAULT_PROTECTED_ACTIVITIES,
    dryRun: false,
    forcedSafeModeReason: safeMode ? safeModeReasons.join('; ') : null,
  });
  const boot = coordinator.start();
  const opt001 = !safeMode && boot.activeIds.includes('OPT-001');

  // Startup mode is applied before delegation because the splash reads it on load.
  const settingsRoot = options.env['DISCORD_USER_DATA_DIR'] ?? appData;
  let startup: StartupOutcome = 'standard';
  try {
    startup = applyStartupMode({
      mode: safeMode ? 'standard' : config.startupMode,
      discordSettingsFile: path.join(
        settingsRoot,
        `discord${channel === 'stable' ? '' : channel}`,
        'settings.json',
      ),
      markerFile: path.join(stateDir, 'quick-start.owned'),
    });
  } catch (cause: unknown) {
    logger.warn('startup', 'Startup mode could not be applied', { cause });
  }

  let privacy: HostStatus['privacy'] = 'stock';
  let patchStatus = opt001 ? 'awaiting-renderer' : 'disabled';
  let persistence = 'no host update seen';

  app.on('before-quit', () => {
    const result = persistToNewerHost({ resourcesDir, selfAsarPath: archiveRoot });
    if (result.action !== 'none') {
      persistence = `${result.action}: ${result.reason}`;
      logger.info('persistence', persistence);
    }
  });

  electron.ipcMain.on('aerisar:boot', (event) => {
    event.returnValue = DISCORD_ORIGIN.test(event.sender.getURL()) ? { opt001 } : null;
  });
  electron.ipcMain.on('aerisar:patch-status', (event, value) => {
    if (DISCORD_ORIGIN.test(event.sender.getURL()) && typeof value === 'string') {
      patchStatus = value.slice(0, 32).replace(/[^a-z-]/g, '');
    }
  });

  // Registered before stock's own ready handlers, so it precedes every client window.
  void app
    .whenReady()
    .then(() => {
      const session = electron.session.defaultSession;
      if (opt001) {
        if (session.registerPreloadScript === undefined) {
          patchStatus = 'unsupported-electron';
        } else {
          session.registerPreloadScript({
            type: 'frame',
            filePath: path.join(archiveRoot, 'preload.js'),
          });
        }
      }
      if (!safeMode && config.privacyMode !== 'standard') {
        if (combined && vencordBlocksAnalytics(appData)) {
          privacy = 'provided-by-vencord';
        } else {
          installTelemetryFilter(session.webRequest);
          privacy = 'filtering';
        }
      }
      const gpu = app.getGPUFeatureStatus?.() as Record<string, string> | undefined;
      if (gpu !== undefined) {
        capabilities = {
          ...capabilities,
          gpuHardwareAccelerated: gpu['gpu_compositing']?.startsWith('enabled') ?? null,
          webgl2Available: gpu['webgl2']?.startsWith('enabled') ?? null,
        };
      }
    })
    .catch((cause: unknown) => {
      logger.error('bootstrap', 'Aerisar ready-time integration failed', { cause });
    });

  // Observe-only governor: it classifies activity and never defers client work.
  const governor = new ResourceGovernor(5000, Number.MAX_SAFE_INTEGER);
  let mainWindow: WindowLike | null = null;
  let lastObserved = 0;
  const observe = (): void => {
    const window = mainWindow;
    if (window === null || window.isDestroyed()) {
      return;
    }
    let state: WorkloadState = 'tray-idle';
    if (window.isVisible()) {
      state = window.isFocused() ? 'foreground' : 'background';
    }
    lastObserved = Math.max(lastObserved + 1, Date.now());
    governor.observe({
      state,
      observedAtMs: lastObserved,
      protectedActivities: window.webContents.isCurrentlyAudible?.()
        ? { ...DEFAULT_PROTECTED_ACTIVITIES, media: 'active' }
        : DEFAULT_PROTECTED_ACTIVITIES,
    });
  };

  app.on('browser-window-created', ((_event: unknown, window: WindowLike) => {
    window.webContents.once('did-finish-load', () => {
      if (!DISCORD_ORIGIN.test(window.webContents.getURL())) {
        return;
      }
      mainWindow = window;
      crashGuard.markStartupCompletedSync();
      for (const event of ['focus', 'blur', 'hide', 'show', 'minimize', 'restore']) {
        window.on(event, observe);
      }
      observe();
    });
  }) as (...args: never[]) => void);

  const diagnostics = new DiagnosticsCollector({
    capacity: 64,
    overheadBudgetMs: 5,
    bindings: {
      runtimeRole: 'electron-main',
      ...(app.getAppMetrics === undefined
        ? {}
        : { app: { getAppMetrics: () => app.getAppMetrics?.() ?? [] } }),
      process,
    },
  });

  return {
    stateDir,
    logger,
    store,
    controller: new SettingsController(store, registry, () => ({
      capabilities,
      protectedActivities: DEFAULT_PROTECTED_ACTIVITIES,
    })),
    capabilities: () => capabilities,
    status: () => ({ safeModeReasons, startup, privacy, opt001: patchStatus, persistence }),
    governor: () => {
      observe();
      const decision = governor.evaluate(Math.max(Date.now(), lastObserved));
      return { state: decision.state, reason: decision.reason };
    },
    clearCrashLoop: async () => (await crashGuard.recoverFromSafeMode('manual-reset')).ok,
    collectDiagnostics: () => diagnostics.collectSnapshot(),
    exportDiagnostics: () => {
      const report = exportSanitizedDiagnosticsReport({
        collector: diagnostics,
        logger,
        policy: coordinator.getLastSnapshot()?.resolution ?? boot.resolution,
      });
      const directory = path.join(stateDir, 'diagnostics');
      fs.mkdirSync(directory, { recursive: true });
      const file = path.join(directory, `report-${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
      return file;
    },
  };
}

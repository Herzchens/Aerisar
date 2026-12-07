export const SUBSYSTEM_IDS = [
  'bootstrap',
  'compatibility',
  'diagnostics',
  'updater',
  'privacy',
  'gpu',
  'runtimeOptimizer',
  'memory',
  'resourceGovernor',
  'settings',
] as const;

export type SubsystemId = (typeof SUBSYSTEM_IDS)[number];

export const SUBSYSTEM_INITIAL_MODES = [
  'stock-equivalent',
  'required',
  'local-opt-in',
  'standard',
  'stock-compatible',
  'stock-flags',
  'observe-disabled',
  'observe',
  'minimal-trusted-ui',
] as const;

export type SubsystemInitialMode = (typeof SUBSYSTEM_INITIAL_MODES)[number];

export interface SubsystemContract {
  readonly id: SubsystemId;
  readonly responsibility: string;
  readonly initialMode: SubsystemInitialMode;
}

export const DEFAULT_SUBSYSTEM_MATRIX: readonly SubsystemContract[] = [
  {
    id: 'bootstrap',
    responsibility: 'Native delegation, lifecycle, contract detection',
    initialMode: 'stock-equivalent',
  },
  {
    id: 'compatibility',
    responsibility: 'Topology recognition, fingerprints, gates, journal, safe mode, repair',
    initialMode: 'required',
  },
  {
    id: 'diagnostics',
    responsibility: 'Capability discovery, bounded metrics, local reports, benchmark attribution',
    initialMode: 'local-opt-in',
  },
  {
    id: 'updater',
    responsibility: 'Standard / Quick Start / Skip Updater, persistence and manual repair',
    initialMode: 'standard',
  },
  {
    id: 'privacy',
    responsibility: 'Explicit controls for telemetry, metrics, and crash uploads',
    initialMode: 'stock-compatible',
  },
  {
    id: 'gpu',
    responsibility: 'Preserve GPU capability, detect failures, recovery and diagnostics',
    initialMode: 'stock-flags',
  },
  {
    id: 'runtimeOptimizer',
    responsibility: 'Fingerprinted, reversible, per-patch algorithm improvements',
    initialMode: 'observe-disabled',
  },
  {
    id: 'memory',
    responsibility: 'Heap/native observability, targeted resource lifecycle, measured cache policy',
    initialMode: 'observe',
  },
  {
    id: 'resourceGovernor',
    responsibility: 'Activity-aware reduction of confirmed redundant workload',
    initialMode: 'observe',
  },
  {
    id: 'settings',
    responsibility: 'Local config, active/skipped/failed features, safe rollback',
    initialMode: 'minimal-trusted-ui',
  },
] as const;

export const HOST_TOPOLOGY_KINDS = [
  'stock',
  'vencord',
  'aerisar',
  'combined',
  'openasar-migration',
  'unknown',
] as const;

export type HostTopologyKind = (typeof HOST_TOPOLOGY_KINDS)[number];

export const RELEASE_CHANNEL_KINDS = ['stable', 'ptb', 'canary', 'development', 'unknown'] as const;

export type ReleaseChannelKind = (typeof RELEASE_CHANNEL_KINDS)[number];

export const DISCORD_PROCESS_ROLES = [
  'browser',
  'renderer',
  'gpu-process',
  'utility',
  'crashpad-handler',
  'preload',
  'node-fixture',
  'unknown',
] as const;

export type DiscordProcessRole = (typeof DISCORD_PROCESS_ROLES)[number];

export const DESKTOP_CORE_STARTUP_KEYS = [
  'Constants',
  'GPUSettings',
  'analytics',
  'appSettings',
  'autoStart',
  'buildInfo',
  'crashReporterSetup',
  'logger',
  'paths',
  'splashScreen',
  'updater',
] as const;

export type DesktopCoreStartupKey = (typeof DESKTOP_CORE_STARTUP_KEYS)[number];

export const COMPATIBILITY_VERDICTS = [
  'compatible',
  'degraded',
  'incompatible',
  'unknown',
] as const;

export type CompatibilityVerdict = (typeof COMPATIBILITY_VERDICTS)[number];

export const ELECTRON_RUNTIME_ROLES = [
  'electron-main',
  'electron-preload',
  'electron-renderer',
  'node-fixture',
] as const;

export type ElectronRuntimeRole = (typeof ELECTRON_RUNTIME_ROLES)[number];

export const SUPPORTED_PLATFORMS = ['win32', 'linux', 'darwin'] as const;

export type SupportedPlatform = (typeof SUPPORTED_PLATFORMS)[number];

export const PROTECTED_ACTIVITIES = [
  'voice',
  'stream',
  'video',
  'media',
  'notification',
  'gatewayHeartbeat',
  'questUi',
  'orionQuests',
] as const;

export type ProtectedActivity = (typeof PROTECTED_ACTIVITIES)[number];

export type ActivityState = 'active' | 'inactive' | 'unknown';

export type ProtectedActivityState = Readonly<Record<ProtectedActivity, ActivityState>>;

export const DEFAULT_PROTECTED_ACTIVITIES: ProtectedActivityState = {
  voice: 'unknown',
  stream: 'unknown',
  video: 'unknown',
  media: 'unknown',
  notification: 'unknown',
  gatewayHeartbeat: 'unknown',
  questUi: 'unknown',
  orionQuests: 'unknown',
};

export interface RuntimeCapabilities {
  readonly platform: SupportedPlatform;
  readonly runtimeRole: ElectronRuntimeRole;
  readonly topology: HostTopologyKind;
  readonly hostVersion: string | null;
  readonly electronVersion: string | null;
  readonly gpuHardwareAccelerated: boolean | null;
  readonly webgl2Available: boolean | null;
  readonly vencordDetected: boolean;
}

export const PHASE0_FIXTURE_CAPABILITIES: RuntimeCapabilities = {
  platform: 'win32',
  runtimeRole: 'node-fixture',
  topology: 'stock',
  hostVersion: null,
  electronVersion: null,
  gpuHardwareAccelerated: null,
  webgl2Available: null,
  vencordDetected: false,
};

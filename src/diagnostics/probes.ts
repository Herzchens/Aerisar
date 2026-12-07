import v8 from 'node:v8';
import type { ElectronRuntimeRole } from '../contracts/runtime.ts';

export interface DiagnosticApiAvailability {
  readonly available: boolean;
  readonly reason: string;
}

export interface DiagnosticCapabilitiesReport {
  readonly runtimeRole: ElectronRuntimeRole;
  readonly appGetAppMetrics: DiagnosticApiAvailability;
  readonly processGetProcessMemoryInfo: DiagnosticApiAvailability;
  readonly processGetHeapStatistics: DiagnosticApiAvailability;
  readonly processGetBlinkMemoryInfo: DiagnosticApiAvailability;
  readonly processMemoryUsage: DiagnosticApiAvailability;
  readonly processResourceUsage: DiagnosticApiAvailability;
  readonly cdpMemory: DiagnosticApiAvailability;
  readonly chromiumMemoryInfra: DiagnosticApiAvailability;
  readonly detailedTracingEnabled: boolean;
}

export interface ElectronAppMetricMemory {
  readonly workingSetSize: number; // KiB in Electron ProcessMetric
  readonly peakWorkingSetSize?: number; // KiB
  readonly privateBytes?: number; // KiB
}

export interface ElectronAppMetricCpu {
  readonly percentCPUUsage?: number;
  readonly idleWakeupsPerSecond?: number;
}

export interface ElectronAppMetricSample {
  readonly pid: number;
  readonly type: string;
  readonly name?: string;
  readonly creationTime?: number;
  readonly cpu?: ElectronAppMetricCpu;
  readonly memory?: ElectronAppMetricMemory;
}

export interface ElectronProcessMemoryInfo {
  readonly residentSet?: number; // KiB on Linux/macOS/Windows where present
  readonly private: number; // KiB
  readonly shared: number; // KiB
}

export interface ElectronBlinkMemoryInfo {
  readonly allocated: number; // KiB
  readonly total: number; // KiB
}

export interface DiagnosticsRuntimeBindings {
  readonly runtimeRole?: ElectronRuntimeRole;
  readonly detailedTracingEnabled?: boolean;
  readonly app?: {
    readonly getAppMetrics?: () => readonly ElectronAppMetricSample[];
  };
  readonly process?: {
    readonly pid?: number;
    readonly ppid?: number;
    readonly getProcessMemoryInfo?: () =>
      | Promise<ElectronProcessMemoryInfo>
      | ElectronProcessMemoryInfo;
    readonly getHeapStatistics?: () => v8.HeapInfo;
    readonly getBlinkMemoryInfo?: () => ElectronBlinkMemoryInfo;
    readonly memoryUsage?: () => NodeJS.MemoryUsage;
    readonly resourceUsage?: () => NodeJS.ResourceUsage;
  };
  readonly cdpMemoryAdapter?: {
    readonly available?: boolean;
    readonly sampleDomCounters?: () => Promise<Readonly<Record<string, number>>>;
  };
  readonly contentTracing?: {
    readonly getCategories?: () => Promise<readonly string[]>;
  };
}

export function probeDiagnosticCapabilities(
  bindings: DiagnosticsRuntimeBindings = {},
): DiagnosticCapabilitiesReport {
  const proc = bindings.process;
  const runtimeRole: ElectronRuntimeRole =
    bindings.runtimeRole ??
    (typeof process !== 'undefined' && typeof process.versions['electron'] === 'string'
      ? 'electron-main'
      : 'node-fixture');
  const detailedTracingEnabled = bindings.detailedTracingEnabled ?? false;

  const hasGetAppMetrics = typeof bindings.app?.getAppMetrics === 'function';
  const hasProcMemInfo = typeof proc?.getProcessMemoryInfo === 'function';
  const hasHeapStats =
    typeof proc?.getHeapStatistics === 'function' || typeof v8.getHeapStatistics === 'function';
  const hasBlinkInfo = typeof proc?.getBlinkMemoryInfo === 'function';
  const hasMemoryUsage =
    typeof proc?.memoryUsage === 'function' || typeof process.memoryUsage === 'function';
  const hasResourceUsage =
    typeof proc?.resourceUsage === 'function' || typeof process.resourceUsage === 'function';

  const hasCdp =
    detailedTracingEnabled &&
    bindings.cdpMemoryAdapter?.available === true &&
    typeof bindings.cdpMemoryAdapter.sampleDomCounters === 'function';

  const hasMemoryInfra =
    detailedTracingEnabled && typeof bindings.contentTracing?.getCategories === 'function';

  return {
    runtimeRole,
    appGetAppMetrics: {
      available: hasGetAppMetrics,
      reason: hasGetAppMetrics
        ? 'Electron app.getAppMetrics() available'
        : 'Unavailable outside Electron browser/main process',
    },
    processGetProcessMemoryInfo: {
      available: hasProcMemInfo,
      reason: hasProcMemInfo
        ? 'Electron process.getProcessMemoryInfo() available'
        : 'Unavailable in current Node/Electron binding',
    },
    processGetHeapStatistics: {
      available: hasHeapStats,
      reason: hasHeapStats
        ? typeof proc?.getHeapStatistics === 'function'
          ? 'Electron process.getHeapStatistics() available'
          : 'Node v8.getHeapStatistics() available'
        : 'V8 heap statistics unavailable',
    },
    processGetBlinkMemoryInfo: {
      available: hasBlinkInfo,
      reason: hasBlinkInfo
        ? 'Electron process.getBlinkMemoryInfo() available'
        : 'Unavailable outside Electron renderer process',
    },
    processMemoryUsage: {
      available: hasMemoryUsage,
      reason: hasMemoryUsage
        ? 'process.memoryUsage() available'
        : 'process.memoryUsage() unavailable',
    },
    processResourceUsage: {
      available: hasResourceUsage,
      reason: hasResourceUsage
        ? 'process.resourceUsage() available'
        : 'process.resourceUsage() unavailable',
    },
    cdpMemory: {
      available: hasCdp,
      reason: !detailedTracingEnabled
        ? 'Disabled by default (detailed tracing is opt-in)'
        : hasCdp
          ? 'Opt-in internal CDP memory adapter available'
          : 'CDP Memory/HeapProfiler adapter unavailable (remote debugging port never opened)',
    },
    chromiumMemoryInfra: {
      available: hasMemoryInfra,
      reason: !detailedTracingEnabled
        ? 'Disabled by default (detailed tracing is opt-in)'
        : hasMemoryInfra
          ? 'Opt-in Chromium contentTracing available'
          : 'Chromium contentTracing unavailable in current environment',
    },
    detailedTracingEnabled,
  };
}

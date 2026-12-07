import type { PolicyResolutionResult } from '../config/resolver.ts';
import type { CompatibilityProbeReport } from '../compatibility/probe.ts';
import type { RingBufferLogger } from '../logging/logger.ts';
import { redactString, redactValue, type SanitizedLogValue } from '../logging/redactor.ts';
import type { DiagnosticsCollector } from './collector.ts';

export interface ExportDiagnosticsOptions {
  readonly collector: DiagnosticsCollector;
  readonly logger?: RingBufferLogger;
  readonly compatibility?: CompatibilityProbeReport | null;
  readonly policy?: PolicyResolutionResult | null;
  readonly maxSnapshots?: number;
  readonly maxLogs?: number;
  readonly now?: () => Date;
}

export interface SanitizedDiagnosticsReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly zeroTelemetry: true;
  readonly localOnlyExport: true;
  readonly capabilities: SanitizedLogValue;
  readonly overhead: SanitizedLogValue;
  readonly compatibilitySummary: SanitizedLogValue;
  readonly policySummary: SanitizedLogValue;
  readonly snapshots: SanitizedLogValue;
  readonly recentLogs: SanitizedLogValue;
}

const TOKEN_OR_HOME_CHECK_RE =
  /\bmfa\.[A-Za-z0-9_-]{20,}\b|\b[MNO][A-Za-z\d]{22,40}\.[A-Za-z\d_-]{6,8}\.[A-Za-z\d_-]{27,}\b|[A-Za-z]:\\\\?[Uu]sers\\\\?[^\\'"\s]+|\/(?:home|Users)\/[^/'"\s]+/;

// Field names of this report's own schema. The redactor drops every other key.
const SCHEMA_KEYS: ReadonlySet<string> = new Set(
  `appGetAppMetrics arrayBuffersBytes available blinkAllocatedBytes budgetExceededCount budgetMs
  capabilities capturedAt cdpMemory chromiumMemoryInfra collectionDurationMs conflictCount
  context cpu decisionStates desktopCoreStatus detailedTracingEnabled displayPresetLabel effectiveState
  electronRangeSupported electronVersion enabled enabledIds estimatedBufferBytes externalBuffersBytes
  gpuHardwareAccelerated gpuMemoryBytes heapAvailableBytes heapPhysicalBytes heapSizeLimitBytes
  heapTotalBytes heapUsedBytes hostVersion hostVersionSupported id isCurrentProcess isCustomDerived
  lastDurationMs level mallocedMemoryBytes maxDurationMs medianDurationMs memory missingStartupKeys
  monotonicMs notes p95DurationMs percentCpuUsage pid ppid presentStartupKeys privateCommitBytes
  processGeneration processGetBlinkMemoryInfo processGetHeapStatistics processGetProcessMemoryInfo
  processMemoryUsage processResourceUsage reasons ringCapacity ringCount role rssBytes runtimeRole
  safeModeActive sampleCount scope seq sharedBytes systemCpuUs timestamp totalDurationMs unit
  userCpuUs utilityKind value vencordDetected verdict webgl2Available workingSetBytes`.split(/\s+/),
);

function sanitize(value: unknown, maxArrayItems = 32): SanitizedLogValue {
  return redactValue(value, { maxDepth: 6, maxArrayItems, allowedKeys: SCHEMA_KEYS });
}

export function exportSanitizedDiagnosticsReport(
  options: ExportDiagnosticsOptions,
): SanitizedDiagnosticsReport {
  const now = options.now ?? (() => new Date());
  const maxSnapshots = Math.max(1, Math.min(64, Math.trunc(options.maxSnapshots ?? 16)));
  const maxLogs = Math.max(0, Math.min(128, Math.trunc(options.maxLogs ?? 64)));

  const allSnapshots = options.collector.exportSnapshots();
  const boundedSnapshots = allSnapshots.slice(-maxSnapshots);
  const allLogs = options.logger?.exportEntries() ?? [];
  const boundedLogs = maxLogs === 0 ? [] : allLogs.slice(-maxLogs);

  const compatSummaryRaw =
    options.compatibility === undefined || options.compatibility === null
      ? null
      : {
          verdict: options.compatibility.verdict,
          capabilities: options.compatibility.capabilities,
          desktopCoreStatus: options.compatibility.desktopCore.status,
          presentStartupKeys: options.compatibility.desktopCore.presentStartupKeys,
          missingStartupKeys: options.compatibility.desktopCore.missingStartupKeys,
          electronRangeSupported: options.compatibility.electronRangeSupported,
          hostVersionSupported: options.compatibility.hostVersionSupported,
          reasons: options.compatibility.reasons.map((r) => redactString(r, 256)),
        };

  const policySummaryRaw =
    options.policy === undefined || options.policy === null
      ? null
      : {
          effectivePreset: options.policy.effectivePreset,
          displayPresetLabel: options.policy.displayPresetLabel,
          isCustomDerived: options.policy.isCustomDerived,
          safeModeActive: options.policy.safeModeActive,
          enabledIds: options.policy.enabledIds,
          conflictCount: options.policy.conflicts.length,
          decisionStates: options.policy.decisions.map((d) => ({
            id: d.id,
            effectiveState: d.effectiveState,
            enabled: d.enabled,
          })),
        };

  return {
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    zeroTelemetry: true,
    localOnlyExport: true,
    capabilities: sanitize(options.collector.getCapabilities()),
    overhead: sanitize(options.collector.getOverheadReport()),
    compatibilitySummary: sanitize(compatSummaryRaw),
    policySummary: sanitize(policySummaryRaw, 64),
    // Each process gets its own redaction budget; one budget cannot hold a whole snapshot.
    snapshots: boundedSnapshots.map(({ processes, ...header }) => ({
      header: sanitize(header),
      processes: processes.slice(0, 64).map((entry) => sanitize(entry)),
      omittedProcesses: Math.max(0, processes.length - 64),
    })),
    recentLogs: boundedLogs.map((entry) => sanitize(entry)),
  };
}

export function verifyExportContainsNoSensitivePatterns(
  report: SanitizedDiagnosticsReport,
): boolean {
  const serialized = JSON.stringify(report);
  return !TOKEN_OR_HOME_CHECK_RE.test(serialized);
}

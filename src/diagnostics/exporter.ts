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
    capabilities: redactValue(options.collector.getCapabilities(), {
      maxDepth: 6,
      maxArrayItems: 32,
    }),
    overhead: redactValue(options.collector.getOverheadReport(), {
      maxDepth: 6,
      maxArrayItems: 32,
    }),
    compatibilitySummary: redactValue(compatSummaryRaw, { maxDepth: 6, maxArrayItems: 32 }),
    policySummary: redactValue(policySummaryRaw, { maxDepth: 6, maxArrayItems: 64 }),
    snapshots: redactValue(boundedSnapshots, { maxDepth: 8, maxArrayItems: maxSnapshots }),
    recentLogs: redactValue(boundedLogs, { maxDepth: 6, maxArrayItems: maxLogs }),
  };
}

export function verifyExportContainsNoSensitivePatterns(
  report: SanitizedDiagnosticsReport,
): boolean {
  const serialized = JSON.stringify(report);
  return !TOKEN_OR_HOME_CHECK_RE.test(serialized);
}

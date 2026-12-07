import type { PresetSelection } from '../config/modes.ts';
import type { AerisarError } from '../contracts/errors.ts';
import type { Result } from '../contracts/result.ts';
import type {
  HostTopologyKind,
  ProtectedActivity,
  RuntimeCapabilities,
  SupportedPlatform,
} from '../contracts/runtime.ts';
import type { RingBufferLogger } from '../logging/logger.ts';

export const TWEAK_CATEGORIES = [
  'startup-updates',
  'webpack-runtime',
  'memory-cache',
  'rendering-gpu',
  'background-scheduling',
  'network-gateway',
  'privacy',
  'compatibility-recovery',
  'diagnostics',
] as const;

export type TweakCategory = (typeof TWEAK_CATEGORIES)[number];

export const EVIDENCE_MATURITIES = [
  'not-implemented',
  'research',
  'experimental',
  'verified-stable',
] as const;

export type EvidenceMaturity = (typeof EVIDENCE_MATURITIES)[number];

export const TWEAK_EFFECTIVE_STATES = [
  'eligible',
  'active',
  'disabled',
  'not-implemented',
  'research',
  'experimental-gated',
  'skipped-incompatible',
  'protected',
  'failed',
  'rollback-failed',
  'restart-required',
] as const;

export type TweakEffectiveState = (typeof TWEAK_EFFECTIVE_STATES)[number];

export interface TweakExecutionContext {
  readonly capabilities: RuntimeCapabilities;
  readonly logger: RingBufferLogger;
  readonly dryRun: boolean;
  readonly executionPhase?: 'startup' | 'runtime';
}

export interface TweakDefinition {
  readonly id: string;
  readonly category: TweakCategory;
  readonly title: string;
  readonly description: string;
  readonly maturity: EvidenceMaturity;
  readonly implemented?: boolean;
  readonly baselineStockEquivalent?: boolean;
  readonly supportedPlatforms: readonly SupportedPlatform[];
  readonly supportedTopologies: readonly HostTopologyKind[];
  readonly historicalModuleId?: string;
  readonly structuralFingerprintNote?: string;
  readonly prerequisites: readonly string[];
  readonly conflictsWith: readonly string[];
  readonly protectedByActivities: readonly ProtectedActivity[];
  readonly restartRequired: boolean;
  readonly defaultPresets: readonly PresetSelection[];
  readonly memoryFirstEligible: boolean;
  readonly rollbackNote: string;
  readonly expectedEffect: string;
  readonly apply: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly revert: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
}

export interface TweakFilterOptions {
  readonly category?: TweakCategory;
  readonly query?: string;
  readonly maturity?: EvidenceMaturity;
}

export interface TweakApplicationReport {
  readonly appliedIds: readonly string[];
  readonly plannedApplyIds: readonly string[];
  readonly plannedRevertIds: readonly string[];
  readonly pendingRestartIds: readonly string[];
  readonly rollbackFailedIds: readonly string[];
  readonly activeIds: readonly string[];
  readonly revertedIds: readonly string[];
  readonly failed: ReadonlyArray<{ readonly id: string; readonly error: AerisarError }>;
}

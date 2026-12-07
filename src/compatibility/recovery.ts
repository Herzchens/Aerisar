import type { ArchiveSlot, TopologyDecision } from './topology.ts';

export interface ReplacementPlan {
  readonly target: 'primary' | 'wrapped';
  readonly stockSource: ArchiveSlot;
  readonly preserveStockFirst: boolean;
}

export function planReplacement(topology: TopologyDecision): ReplacementPlan | null {
  if (topology.kind === 'unknown') {
    return null;
  }
  return {
    target: topology.target,
    stockSource: topology.stockSource,
    preserveStockFirst: topology.stockSource === topology.target,
  };
}

export type TransactionStage =
  | 'prepared'
  | 'backup-verified'
  | 'replacement-published'
  | 'replacement-verified'
  | 'committed';

export interface TransactionJournal {
  readonly stage: TransactionStage;
  readonly previousDigest: string;
  readonly replacementDigest: string;
  readonly stockDigest: string;
}

export type RecoveryDecision = 'keep' | 'restore-previous' | 'manual-repair';

const SHA256 = /^[a-f0-9]{64}$/;

// Pure recovery decision. A caller must independently validate file identities and journal
// provenance under an exclusive lock. No filesystem changes occur here.
export function decideRecovery(
  journal: TransactionJournal,
  targetDigest: string | null,
  previousBackupDigest: string | null,
  stockBackupDigest: string | null,
): RecoveryDecision {
  const { previousDigest, replacementDigest, stockDigest } = journal;
  if (
    ![previousDigest, replacementDigest, stockDigest].every((digest) => SHA256.test(digest)) ||
    previousDigest === replacementDigest
  ) {
    return 'manual-repair';
  }
  if (journal.stage === 'prepared') {
    return targetDigest === previousDigest ? 'keep' : 'manual-repair';
  }
  if (stockBackupDigest !== stockDigest) {
    return 'manual-repair';
  }
  if (journal.stage === 'committed' || journal.stage === 'replacement-verified') {
    if (targetDigest === replacementDigest) {
      return 'keep';
    }
  }
  if (targetDigest === previousDigest) {
    return 'keep';
  }
  if (
    previousBackupDigest === previousDigest &&
    (targetDigest === null || targetDigest === replacementDigest)
  ) {
    return 'restore-previous';
  }
  return 'manual-repair';
}

export interface StartupAttempt {
  readonly generation: string;
  readonly startedAtMs: number;
  readonly completed: boolean;
}

// Conservative bounded crash-loop decision, not an automatic restart mechanism.
export function requiresSafeMode(
  attempts: readonly StartupAttempt[],
  nowMs: number,
  windowMs = 120_000,
  threshold = 3,
): boolean {
  if (
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(windowMs) ||
    windowMs <= 0 ||
    !Number.isSafeInteger(threshold) ||
    threshold < 2 ||
    attempts.length > 256
  ) {
    return true;
  }
  const recent = new Set<string>();
  let previousTime = nowMs;
  for (const attempt of [...attempts].reverse()) {
    if (
      !Number.isSafeInteger(attempt.startedAtMs) ||
      attempt.startedAtMs > previousTime ||
      attempt.generation.length === 0
    ) {
      return true;
    }
    previousTime = attempt.startedAtMs;
    if (nowMs - attempt.startedAtMs > windowMs || attempt.completed) {
      break;
    }
    recent.add(attempt.generation);
  }
  return recent.size >= threshold;
}

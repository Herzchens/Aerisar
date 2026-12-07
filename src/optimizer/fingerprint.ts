import { createHash } from 'node:crypto';

export interface PatchFingerprint {
  readonly id: string;
  readonly hostVersion: string;
  readonly electronVersion: string;
  readonly originalSha256: string;
  readonly expectedLiteral: string;
  readonly replacementLiteral: string;
}

export interface PatchContext {
  readonly hostVersion: string;
  readonly electronVersion: string;
  readonly experimentalOptIn: boolean;
  readonly safeMode: boolean;
  readonly conflictingTransform: boolean;
}

export type PatchResult =
  | { readonly state: 'candidate'; readonly source: string }
  | {
      readonly state: 'skipped';
      readonly source: string;
      readonly reason: 'gate' | 'version' | 'invalid-definition' | 'fingerprint' | 'match-count' | 'size';
    };

const MAX_SOURCE_LENGTH = 2_000_000;
const SHA256 = /^[a-f0-9]{64}$/;

// Offline candidate construction only. This does not evaluate, load or install code.
// A digest is a stricter additional gate than a historical Webpack module number.
export function createPatchCandidate(
  original: string,
  definition: PatchFingerprint,
  context: PatchContext,
): PatchResult {
  const skipped = (reason: Extract<PatchResult, { state: 'skipped' }>['reason']): PatchResult => ({
    state: 'skipped',
    source: original,
    reason,
  });
  if (!context.experimentalOptIn || context.safeMode || context.conflictingTransform) {
    return skipped('gate');
  }
  if (
    !definition.hostVersion ||
    !definition.electronVersion ||
    context.hostVersion !== definition.hostVersion ||
    context.electronVersion !== definition.electronVersion
  ) {
    return skipped('version');
  }
  if (
    !/^[A-Z][A-Z0-9-]{1,31}$/.test(definition.id) ||
    !SHA256.test(definition.originalSha256) ||
    definition.expectedLiteral.length === 0 ||
    definition.expectedLiteral === definition.replacementLiteral
  ) {
    return skipped('invalid-definition');
  }
  if (
    original.length > MAX_SOURCE_LENGTH ||
    definition.expectedLiteral.length > MAX_SOURCE_LENGTH ||
    definition.replacementLiteral.length > MAX_SOURCE_LENGTH
  ) {
    return skipped('size');
  }
  const actualDigest = createHash('sha256').update(original, 'utf8').digest('hex');
  if (actualDigest !== definition.originalSha256) {
    return skipped('fingerprint');
  }
  const first = original.indexOf(definition.expectedLiteral);
  if (
    first < 0 ||
    original.indexOf(definition.expectedLiteral, first + 1) !== -1
  ) {
    return skipped('match-count');
  }
  const newLength = original.length - definition.expectedLiteral.length + definition.replacementLiteral.length;
  if (newLength > MAX_SOURCE_LENGTH) {
    return skipped('size');
  }
  return {
    state: 'candidate',
    source: original.slice(0, first) + definition.replacementLiteral + original.slice(first + definition.expectedLiteral.length),
  };
}

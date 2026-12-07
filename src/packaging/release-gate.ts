import type { ReleaseManifest } from './manifest.ts';

export interface ReleaseEvidence {
  readonly verifiedHead: string | null;
  readonly signedHead: string | null;
  readonly reviewedHead: string | null;
  readonly ciHead: string | null;
  readonly installationMatrixHead: string | null;
  readonly rollbackMatrixHead: string | null;
  readonly licenseAuditHead: string | null;
  readonly maintainerApprovedHead: string | null;
}

export type ReleaseBlocker =
  | 'fixture-only'
  | 'invalid-commit'
  | 'artifact'
  | 'verification'
  | 'signature'
  | 'review'
  | 'ci'
  | 'installation'
  | 'rollback'
  | 'license'
  | 'approval';

export interface ReleaseReadiness {
  readonly ready: boolean;
  readonly blockers: readonly ReleaseBlocker[];
}

// Informational gate; evidence must come from independent trusted checks, not a renderer
// or self-asserted manifest. This function does not publish a release.
export function evaluateReleaseReadiness(
  manifest: ReleaseManifest,
  evidence: ReleaseEvidence,
): ReleaseReadiness {
  const blockers: ReleaseBlocker[] = [];
  const head = manifest.commitSha;
  if (manifest.channel === 'dev') {
    blockers.push('fixture-only');
  }
  if (!/^[a-f0-9]{40}$/.test(head)) {
    blockers.push('invalid-commit');
  }
  if (!manifest.artifacts.some((artifact) => artifact.filename === 'app.asar' && artifact.byteLength > 0 && /^[a-f0-9]{64}$/.test(artifact.sha256))) {
    blockers.push('artifact');
  }
  const gates: readonly [string | null, ReleaseBlocker][] = [
    [evidence.verifiedHead, 'verification'],
    [evidence.signedHead, 'signature'],
    [evidence.reviewedHead, 'review'],
    [evidence.ciHead, 'ci'],
    [evidence.installationMatrixHead, 'installation'],
    [evidence.rollbackMatrixHead, 'rollback'],
    [evidence.licenseAuditHead, 'license'],
    [evidence.maintainerApprovedHead, 'approval'],
  ];
  for (const [verified, blocker] of gates) {
    if (verified !== head) {
      blockers.push(blocker);
    }
  }
  return { ready: blockers.length === 0, blockers };
}

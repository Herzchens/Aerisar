import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { assertSafeJsonStructure, isPlainObject } from '../contracts/ipc.ts';
import { err, ok, tryCatchAsync, type Result } from '../contracts/result.ts';
import type { HostTopologyKind, SupportedPlatform } from '../contracts/runtime.ts';
import { computeSha256Hex } from '../packaging/checksums.ts';
import { readAsarIndex } from './asar-reader.ts';
import {
  assertNoSymlinkFileInside,
  assertNotLiveDiscordPath,
  resolveSafeDirectoryPath,
} from './path-guards.ts';
import { probeOfflineDesktopCoreModule, satisfiesElectronRange } from './probe.ts';
import { verifyReleaseDirectory } from './release-verifier.ts';
import {
  classifyAsarFile,
  inspectInstallationTopology,
  STOCK_BACKUP_FILENAME,
  type AsarRoleKind,
  type TopologyInspection,
} from './topology.ts';

export const TX_DIR_NAME = '.aerisar-tx';
export const LOCK_FILE_NAME = 'install.lock';
export const JOURNAL_FILE_NAME = 'journal.json';
export const BACKUPS_FILE_NAME = 'backups.json';
export const LAST_KNOWN_GOOD_FILENAME = 'last-known-good.asar';

export type TransactionOperation =
  | 'install'
  | 'update'
  | 'migrate-openasar'
  | 'uninstall'
  | 'repair';

export type TransactionPhase =
  | 'prepared'
  | 'backed-up'
  | 'staged'
  | 'swapped'
  | 'verified'
  | 'committed'
  | 'rolled-back';

export interface StockBaselineBackupMeta {
  readonly role: 'stock-baseline';
  readonly filename: typeof STOCK_BACKUP_FILENAME;
  readonly sha256: string;
  readonly byteLength: number;
  readonly hostVersion: string | null;
  readonly sourceFile: string;
  readonly recordedAt: string;
}

export interface LastKnownGoodBackupMeta {
  readonly role: 'last-known-good';
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly version: string;
  readonly targetFile: 'app.asar' | '_app.asar';
  readonly recordedAt: string;
}

export interface BackupCatalog {
  readonly schemaVersion: 1;
  readonly stockBaseline: StockBaselineBackupMeta | null;
  readonly lastKnownGood: LastKnownGoodBackupMeta | null;
}

export interface TransactionJournal {
  readonly schemaVersion: 1;
  readonly txId: string;
  readonly operation: TransactionOperation;
  readonly phase: TransactionPhase;
  readonly targetFile: 'app.asar' | '_app.asar';
  readonly sourceTopology: HostTopologyKind;
  readonly previousTargetKind: AsarRoleKind | null;
  readonly expectedTargetSha256: string;
  readonly preInstallBackupRelativePath: string | null;
  readonly preInstallBackupSha256: string | null;
  readonly stagedRelativePath: string | null;
  readonly stockBackupSha256: string | null;
  readonly preservedMode: number | null;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly failureReason?: string;
}

export interface TransactionFaultHooks {
  readonly beforeLock?: () => void | Promise<void>;
  readonly afterStockBackup?: () => void | Promise<void>;
  readonly afterPreInstallBackup?: () => void | Promise<void>;
  readonly afterStage?: (stagedPath: string) => void | Promise<void>;
  readonly beforeSwap?: (stagedPath: string, targetPath: string) => void | Promise<void>;
  readonly afterSwapBeforeVerify?: (targetPath: string) => void | Promise<void>;
  readonly afterVerifyBeforeCommit?: () => void | Promise<void>;
}

export interface InstallTransactionOptions {
  /** Explicit maintainer/user opt-in to mutate a real Discord installation. Default false. */
  readonly allowLiveHost?: boolean;
  readonly resourcesDir: string;
  readonly releaseDir: string;
  readonly platform?: SupportedPlatform;
  readonly staleLockMaxAgeMs?: number;
  readonly enforceHostVersionMatch?: boolean;
  readonly now?: () => Date;
  readonly faultHooks?: TransactionFaultHooks;
}

export interface InstallTransactionResult {
  readonly txId: string;
  readonly operation: TransactionOperation;
  readonly targetFile: 'app.asar' | '_app.asar';
  readonly previousTopology: HostTopologyKind;
  readonly finalTopology: HostTopologyKind;
  readonly installedSha256: string;
  readonly stockBackupSha256: string;
  readonly journal: TransactionJournal;
  readonly inspection: TopologyInspection;
}

export interface UninstallTransactionOptions {
  /** Explicit maintainer/user opt-in to mutate a real Discord installation. Default false. */
  readonly allowLiveHost?: boolean;
  readonly resourcesDir: string;
  readonly platform?: SupportedPlatform;
  readonly staleLockMaxAgeMs?: number;
  readonly cleanupTransactionMetadata?: boolean;
  readonly now?: () => Date;
  readonly faultHooks?: TransactionFaultHooks;
}

export interface UninstallTransactionResult {
  readonly txId: string;
  readonly restoredTargetFile: 'app.asar' | '_app.asar';
  readonly restoredSha256: string;
  readonly preservedVencord: boolean;
  readonly finalTopology: HostTopologyKind;
}

export interface RecoveryTransactionResult {
  readonly recovered: boolean;
  readonly actionTaken:
    | 'none'
    | 'restored-pre-install'
    | 'restored-last-known-good'
    | 'restored-stock-baseline'
    | 'cleaned-staging';
  readonly clearedStaleLock: boolean;
  readonly finalTopology: HostTopologyKind;
  readonly details: string;
}

const DEFAULT_STALE_LOCK_MS = 300_000;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PRE_INSTALL_REL_RE = /^\.aerisar-tx\/pre-install-[A-Za-z0-9-]+\.asar$/;
const STAGED_REL_RE = /^\.aerisar-tx\/stage-[A-Za-z0-9-]+\.asar$/;
const EXPECTED_LKG_REL = `${TX_DIR_NAME}/${LAST_KNOWN_GOOD_FILENAME}`;
const VALID_OPERATIONS: ReadonlySet<string> = new Set([
  'install',
  'update',
  'migrate-openasar',
  'uninstall',
  'repair',
]);
const VALID_PHASES: ReadonlySet<string> = new Set([
  'prepared',
  'backed-up',
  'staged',
  'swapped',
  'verified',
  'committed',
  'rolled-back',
]);

function getErrCode(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code: unknown }).code)
    : '';
}

async function computeFileSha256AndSize(
  filePath: string,
): Promise<Result<{ readonly sha256: string; readonly byteLength: number }, AerisarError>> {
  const bytesRes = await tryCatchAsync(
    () => fs.readFile(filePath),
    (cause) => createAerisarError('IO_FAILED', 'Failed reading file for checksum', { cause }),
  );
  if (!bytesRes.ok) {
    return bytesRes;
  }
  return ok({
    sha256: computeSha256Hex(bytesRes.value),
    byteLength: bytesRes.value.byteLength,
  });
}

async function atomicWriteUtf8(
  filePath: string,
  content: string,
): Promise<Result<void, AerisarError>> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `${path.basename(filePath)}.${randomUUID()}.tmp`);
  try {
    const handle = await fs.open(tmpPath, 'w', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, filePath);
    return ok(undefined);
  } catch (cause: unknown) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    return err(
      createAerisarError('IO_FAILED', `Atomic file write failed for "${path.basename(filePath)}"`, {
        cause,
      }),
    );
  }
}

async function copyFileSyncedVerified(
  sourcePath: string,
  destPath: string,
  expectedSha256?: string,
): Promise<Result<{ readonly sha256: string; readonly byteLength: number }, AerisarError>> {
  const dir = path.dirname(destPath);
  const tmpPath = path.join(dir, `.${path.basename(destPath)}.${randomUUID()}.stage`);
  try {
    const srcStat = await fs.lstat(sourcePath);
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      return err(
        createAerisarError(
          'PATH_TRAVERSAL_REJECTED',
          `Refusing non-regular or symlinked source "${path.basename(sourcePath)}"`,
        ),
      );
    }
    try {
      const destStat = await fs.lstat(destPath);
      if (destStat.isSymbolicLink()) {
        return err(
          createAerisarError(
            'PATH_TRAVERSAL_REJECTED',
            `Refusing symlinked destination "${path.basename(destPath)}"`,
          ),
        );
      }
    } catch (innerCause: unknown) {
      if (getErrCode(innerCause) !== 'ENOENT') {
        return err(
          createAerisarError('IO_FAILED', 'Failed inspecting staging destination', {
            cause: innerCause,
          }),
        );
      }
    }

    const bytes = await fs.readFile(sourcePath);
    const sha256 = computeSha256Hex(bytes);
    if (expectedSha256 !== undefined && sha256 !== expectedSha256) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'Source file SHA-256 mismatch during staging', {
          metadata: { expectedSha256, actualSha256: sha256 },
        }),
      );
    }

    const handle = await fs.open(tmpPath, 'w', 0o644);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }

    const verifyWritten = await computeFileSha256AndSize(tmpPath);
    if (!verifyWritten.ok) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      return verifyWritten;
    }
    if (verifyWritten.value.sha256 !== sha256) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      return err(
        createAerisarError(
          'INTEGRITY_MISMATCH',
          'Staged file verification failed checksum after sync',
        ),
      );
    }

    await fs.rename(tmpPath, destPath);
    return ok({ sha256, byteLength: bytes.byteLength });
  } catch (cause: unknown) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    return err(
      createAerisarError(
        'TRANSACTION_FAILED',
        `Failed staging verified file "${path.basename(destPath)}"`,
        { cause, metadata: { code: getErrCode(cause) } },
      ),
    );
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause: unknown) {
    return getErrCode(cause) === 'EPERM';
  }
}

interface LockHandle {
  readonly lockPath: string;
  readonly release: () => Promise<void>;
}

async function acquireTransactionLock(
  txDir: string,
  txId: string,
  now: Date,
  staleLockMaxAgeMs = DEFAULT_STALE_LOCK_MS,
): Promise<Result<LockHandle, AerisarError>> {
  const safeLockRes = await assertNoSymlinkFileInside(txDir, LOCK_FILE_NAME);
  if (!safeLockRes.ok) {
    return safeLockRes;
  }
  const lockPath = safeLockRes.value;
  const payload = `${JSON.stringify({ pid: process.pid, txId, acquiredAt: now.toISOString(), acquiredAtMs: now.getTime() })}\n`;

  const tryCreate = async (): Promise<Result<LockHandle, AerisarError>> => {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      return ok({
        lockPath,
        release: async () => {
          await fs.rm(lockPath, { force: true }).catch(() => undefined);
        },
      });
    } catch (cause: unknown) {
      if (getErrCode(cause) !== 'EEXIST') {
        return err(
          createAerisarError('IO_FAILED', 'Failed to create installation lockfile', { cause }),
        );
      }
      return err(
        createAerisarError('LOCK_CONTENTION', 'Another Aerisar transaction lock is currently held'),
      );
    }
  };

  const firstAttempt = await tryCreate();
  if (firstAttempt.ok || firstAttempt.error.code !== 'LOCK_CONTENTION') {
    return firstAttempt;
  }

  // Inspect existing lock for provably dead PID or stale age before deciding contention
  try {
    const rawLock = await fs.readFile(lockPath, 'utf8');
    const parsed: unknown = JSON.parse(rawLock);
    if (isPlainObject(parsed)) {
      const lockPid = typeof parsed['pid'] === 'number' ? parsed['pid'] : -1;
      const lockTimeMs = typeof parsed['acquiredAtMs'] === 'number' ? parsed['acquiredAtMs'] : 0;
      const isAgeStale = lockTimeMs > 0 && now.getTime() - lockTimeMs > staleLockMaxAgeMs;
      const pidDead = lockPid > 0 && lockPid !== process.pid && !isPidAlive(lockPid);
      if (pidDead && isAgeStale) {
        await fs.rm(lockPath, { force: true });
        return tryCreate();
      }
    }
  } catch {
    // Keep active contention fail-closed if lockfile unreadable/actively being written
  }

  return firstAttempt;
}

async function readJsonFileSafe(filePath: string): Promise<Result<unknown | null, AerisarError>> {
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink()) {
      return err(
        createAerisarError(
          'PATH_TRAVERSAL_REJECTED',
          `Refusing symlinked JSON file "${path.basename(filePath)}"`,
        ),
      );
    }
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const safe = assertSafeJsonStructure(parsed);
    if (!safe.ok) {
      return safe;
    }
    return ok(parsed);
  } catch (cause: unknown) {
    if (getErrCode(cause) === 'ENOENT') {
      return ok(null);
    }
    return err(
      createAerisarError('INTEGRITY_MISMATCH', `Corrupt JSON file "${path.basename(filePath)}"`, {
        cause,
      }),
    );
  }
}

async function readBackupCatalog(txDir: string): Promise<BackupCatalog> {
  const backupsPath = path.join(txDir, BACKUPS_FILE_NAME);
  const res = await readJsonFileSafe(backupsPath);
  if (!res.ok || res.value === null || !isPlainObject(res.value)) {
    return { schemaVersion: 1, stockBaseline: null, lastKnownGood: null };
  }
  const rawStock = res.value['stockBaseline'];
  const rawLkg = res.value['lastKnownGood'];

  let stockBaseline: StockBaselineBackupMeta | null = null;
  if (
    isPlainObject(rawStock) &&
    rawStock['role'] === 'stock-baseline' &&
    rawStock['filename'] === STOCK_BACKUP_FILENAME &&
    typeof rawStock['sha256'] === 'string' &&
    SHA256_RE.test(rawStock['sha256']) &&
    typeof rawStock['byteLength'] === 'number' &&
    typeof rawStock['sourceFile'] === 'string' &&
    typeof rawStock['recordedAt'] === 'string'
  ) {
    stockBaseline = {
      role: 'stock-baseline',
      filename: STOCK_BACKUP_FILENAME,
      sha256: rawStock['sha256'],
      byteLength: rawStock['byteLength'],
      hostVersion: typeof rawStock['hostVersion'] === 'string' ? rawStock['hostVersion'] : null,
      sourceFile: rawStock['sourceFile'],
      recordedAt: rawStock['recordedAt'],
    };
  }

  let lastKnownGood: LastKnownGoodBackupMeta | null = null;
  if (
    isPlainObject(rawLkg) &&
    rawLkg['role'] === 'last-known-good' &&
    rawLkg['filename'] === EXPECTED_LKG_REL &&
    typeof rawLkg['sha256'] === 'string' &&
    SHA256_RE.test(rawLkg['sha256']) &&
    typeof rawLkg['byteLength'] === 'number' &&
    typeof rawLkg['version'] === 'string' &&
    (rawLkg['targetFile'] === 'app.asar' || rawLkg['targetFile'] === '_app.asar') &&
    typeof rawLkg['recordedAt'] === 'string'
  ) {
    lastKnownGood = {
      role: 'last-known-good',
      filename: EXPECTED_LKG_REL,
      sha256: rawLkg['sha256'],
      byteLength: rawLkg['byteLength'],
      version: rawLkg['version'],
      targetFile: rawLkg['targetFile'],
      recordedAt: rawLkg['recordedAt'],
    };
  }

  return { schemaVersion: 1, stockBaseline, lastKnownGood };
}

async function writeJournal(
  txDir: string,
  journal: TransactionJournal,
): Promise<Result<void, AerisarError>> {
  return atomicWriteUtf8(
    path.join(txDir, JOURNAL_FILE_NAME),
    `${JSON.stringify(journal, null, 2)}\n`,
  );
}

async function writeBackupCatalog(
  txDir: string,
  catalog: BackupCatalog,
): Promise<Result<void, AerisarError>> {
  return atomicWriteUtf8(
    path.join(txDir, BACKUPS_FILE_NAME),
    `${JSON.stringify(catalog, null, 2)}\n`,
  );
}

function parseJournalObject(raw: unknown): TransactionJournal | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const operation = raw['operation'];
  const phase = raw['phase'];
  const expectedTargetSha256 = raw['expectedTargetSha256'];
  const preInstallRel = raw['preInstallBackupRelativePath'];
  const preInstallSha = raw['preInstallBackupSha256'];
  const stagedRel = raw['stagedRelativePath'];
  const stockSha = raw['stockBackupSha256'];

  if (
    raw['schemaVersion'] !== 1 ||
    typeof raw['txId'] !== 'string' ||
    raw['txId'].length === 0 ||
    typeof operation !== 'string' ||
    !VALID_OPERATIONS.has(operation) ||
    typeof phase !== 'string' ||
    !VALID_PHASES.has(phase) ||
    (raw['targetFile'] !== 'app.asar' && raw['targetFile'] !== '_app.asar') ||
    typeof raw['sourceTopology'] !== 'string' ||
    typeof expectedTargetSha256 !== 'string' ||
    !SHA256_RE.test(expectedTargetSha256) ||
    typeof raw['startedAt'] !== 'string' ||
    typeof raw['updatedAt'] !== 'string'
  ) {
    return null;
  }

  if (
    preInstallRel !== null &&
    (typeof preInstallRel !== 'string' || !PRE_INSTALL_REL_RE.test(preInstallRel))
  ) {
    return null;
  }
  if (
    preInstallSha !== null &&
    (typeof preInstallSha !== 'string' || !SHA256_RE.test(preInstallSha))
  ) {
    return null;
  }
  if (stagedRel !== null && (typeof stagedRel !== 'string' || !STAGED_REL_RE.test(stagedRel))) {
    return null;
  }
  if (stockSha !== null && (typeof stockSha !== 'string' || !SHA256_RE.test(stockSha))) {
    return null;
  }

  return {
    schemaVersion: 1,
    txId: raw['txId'],
    operation: operation as TransactionOperation,
    phase: phase as TransactionPhase,
    targetFile: raw['targetFile'],
    sourceTopology: raw['sourceTopology'] as HostTopologyKind,
    previousTargetKind:
      typeof raw['previousTargetKind'] === 'string'
        ? (raw['previousTargetKind'] as AsarRoleKind)
        : null,
    expectedTargetSha256,
    preInstallBackupRelativePath: preInstallRel,
    preInstallBackupSha256: preInstallSha,
    stagedRelativePath: stagedRel,
    stockBackupSha256: stockSha,
    preservedMode: typeof raw['preservedMode'] === 'number' ? raw['preservedMode'] : null,
    startedAt: raw['startedAt'],
    updatedAt: raw['updatedAt'],
    ...(typeof raw['failureReason'] === 'string' ? { failureReason: raw['failureReason'] } : {}),
  };
}

async function restoreModeBestEffort(filePath: string, mode: number | null): Promise<void> {
  if (mode === null) {
    return;
  }
  await fs.chmod(filePath, mode & 0o777).catch(() => undefined);
}

async function rollbackTargetFromBackup(
  resourcesDir: string,
  txDir: string,
  journal: TransactionJournal,
  now: Date,
  reason: string,
): Promise<void> {
  const targetPath = path.join(resourcesDir, journal.targetFile);
  if (journal.preInstallBackupRelativePath !== null && journal.preInstallBackupSha256 !== null) {
    const safeBackup = await assertNoSymlinkFileInside(
      resourcesDir,
      journal.preInstallBackupRelativePath,
    );
    if (safeBackup.ok) {
      const restoreStage = path.join(resourcesDir, `${journal.targetFile}.rollback.tmp`);
      const copyRes = await copyFileSyncedVerified(
        safeBackup.value,
        restoreStage,
        journal.preInstallBackupSha256,
      );
      if (copyRes.ok) {
        await fs.rename(restoreStage, targetPath).catch(() => undefined);
        await restoreModeBestEffort(targetPath, journal.preservedMode);
      }
    }
  }
  if (journal.stagedRelativePath !== null) {
    const stagedAbs = path.join(resourcesDir, journal.stagedRelativePath);
    await fs.rm(stagedAbs, { force: true }).catch(() => undefined);
  }
  await writeJournal(txDir, {
    ...journal,
    phase: 'rolled-back',
    updatedAt: now.toISOString(),
    failureReason: reason,
  });
}

export async function installOrUpdateAerisar(
  options: InstallTransactionOptions,
): Promise<Result<InstallTransactionResult, AerisarError>> {
  const now = options.now ?? (() => new Date());
  const platform: SupportedPlatform =
    options.platform ??
    (process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin'
      ? process.platform
      : 'win32');

  // 1. Refuse live Discord directory mutations & symlinks on both resourcesDir and releaseDir
  if (options.allowLiveHost !== true) {
    const liveGuard = assertNotLiveDiscordPath(options.resourcesDir);
    if (!liveGuard.ok) {
      return liveGuard;
    }
  }

  const safeResourcesRes = await resolveSafeDirectoryPath(options.resourcesDir, {
    forbidLiveDiscord: options.allowLiveHost !== true,
    checkExistingFiles: ['app.asar', '_app.asar', STOCK_BACKUP_FILENAME, TX_DIR_NAME],
  });
  if (!safeResourcesRes.ok) {
    return safeResourcesRes;
  }
  const resourcesDir = safeResourcesRes.value;

  const safeReleaseRes = await resolveSafeDirectoryPath(options.releaseDir, {
    forbidLiveDiscord: true,
    checkExistingFiles: ['app.asar', 'manifest.json', 'SHA256SUMS.txt'],
  });
  if (!safeReleaseRes.ok) {
    return safeReleaseRes;
  }
  const releaseDir = safeReleaseRes.value;

  // 2. Verify candidate Aerisar release artifact integrity BEFORE mutating target
  const releaseVerified = await verifyReleaseDirectory(releaseDir);
  if (!releaseVerified.ok) {
    return releaseVerified;
  }
  const releaseManifest = releaseVerified.value.manifest;
  const releaseArtifact = releaseManifest.artifacts[0];
  if (releaseArtifact === undefined) {
    return err(
      createAerisarError('INTEGRITY_MISMATCH', 'Verified release manifest missing app.asar entry'),
    );
  }
  if (!releaseManifest.supportedPlatforms.includes(platform)) {
    return err(
      createAerisarError(
        'UNSUPPORTED_TOPOLOGY',
        `Release artifact does not support platform "${platform}"`,
      ),
    );
  }

  // 3. Check for interrupted transaction BEFORE starting a new mutation
  const txDir = path.join(resourcesDir, TX_DIR_NAME);
  await tryCatchAsync(
    () => fs.mkdir(txDir, { recursive: true }),
    (cause) =>
      createAerisarError('IO_FAILED', 'Failed to prepare transaction directory', { cause }),
  );

  const preExistingJournalRaw = await readJsonFileSafe(path.join(txDir, JOURNAL_FILE_NAME));
  if (preExistingJournalRaw.ok && preExistingJournalRaw.value !== null) {
    const prior = parseJournalObject(preExistingJournalRaw.value);
    if (prior !== null && prior.phase !== 'committed' && prior.phase !== 'rolled-back') {
      return err(
        createAerisarError(
          'TRANSACTION_FAILED',
          `Pending interrupted transaction "${prior.txId}" (phase: ${prior.phase}) must be recovered before new install`,
        ),
      );
    }
  }

  if (options.faultHooks?.beforeLock !== undefined) {
    try {
      await options.faultHooks.beforeLock();
    } catch (cause: unknown) {
      return err(
        createAerisarError('TRANSACTION_FAILED', 'Fault before transaction lock', { cause }),
      );
    }
  }

  const txId = randomUUID();
  const lockRes = await acquireTransactionLock(
    txDir,
    txId,
    now(),
    options.staleLockMaxAgeMs ?? DEFAULT_STALE_LOCK_MS,
  );
  if (!lockRes.ok) {
    return lockRes;
  }

  const lock = lockRes.value;
  try {
    // 4. Inspect installation topology under lock (prevents Vencord persistence races)
    const inspectRes = await inspectInstallationTopology(resourcesDir, { platform });
    if (!inspectRes.ok) {
      return inspectRes;
    }
    const inspection = inspectRes.value;

    if (inspection.topology === 'unknown' || inspection.targetRelativeFile === null) {
      return err(
        createAerisarError(
          'UNSUPPORTED_TOPOLOGY',
          `Refusing to overwrite unknown/unsupported topology: ${inspection.reasons.join('; ')}`,
        ),
      );
    }

    if (platform === 'darwin' && inspection.macosShipItDetected) {
      return err(
        createAerisarError(
          'UNSUPPORTED_TOPOLOGY',
          'macOS ShipIt bundle environment detected; staged ShipIt modification is disabled pending platform validation',
        ),
      );
    }

    if (
      inspection.electronVersionHint !== null &&
      !satisfiesElectronRange(
        inspection.electronVersionHint,
        releaseManifest.supportedElectronRange,
      )
    ) {
      return err(
        createAerisarError(
          'UNSUPPORTED_TOPOLOGY',
          `Host Electron version "${inspection.electronVersionHint}" is outside release range "${releaseManifest.supportedElectronRange}"`,
        ),
      );
    }

    if (
      options.enforceHostVersionMatch === true &&
      inspection.hostVersion !== null &&
      !releaseManifest.supportedDiscordHosts.some((h) => {
        if (h === inspection.hostVersion) {
          return true;
        }
        return (
          inspection.releaseChannel !== 'unknown' &&
          h === `${inspection.releaseChannel}:${inspection.hostVersion}`
        );
      })
    ) {
      return err(
        createAerisarError(
          'UNSUPPORTED_TOPOLOGY',
          `Discord host version "${inspection.hostVersion}" is not listed in release supportedDiscordHosts`,
        ),
      );
    }

    // 5. Verify stock backup availability and prevent recursive Aerisar-as-stock backup
    if (inspection.topology === 'openasar-migration') {
      if (inspection.migrationBackupRelativeFile === null) {
        return err(
          createAerisarError(
            'UNSUPPORTED_TOPOLOGY',
            'OpenAsar migration refused: no verified stock app.asar backup found',
          ),
        );
      }
    }

    if (
      (inspection.topology === 'aerisar' || inspection.topology === 'combined') &&
      inspection.stockBackupStatus !== 'present-valid'
    ) {
      return err(
        createAerisarError(
          'INTEGRITY_MISMATCH',
          `Cannot update ${inspection.topology} installation because preserved ${STOCK_BACKUP_FILENAME} is ${inspection.stockBackupStatus}`,
        ),
      );
    }

    const stockSourceRel = inspection.stockSourceRelativeFile;
    if (stockSourceRel === null) {
      return err(
        createAerisarError(
          'UNSUPPORTED_TOPOLOGY',
          'Unable to identify genuine stock ASAR source for delegation',
        ),
      );
    }
    const stockSourceAbs = path.join(resourcesDir, stockSourceRel);
    const stockClassification = await classifyAsarFile(stockSourceAbs);
    if (stockClassification.kind !== 'stock') {
      return err(
        createAerisarError(
          'RECURSIVE_DELEGATION_REJECTED',
          `Stock delegation source "${stockSourceRel}" classified as "${stockClassification.kind}" instead of stock`,
        ),
      );
    }

    const operation: TransactionOperation =
      inspection.topology === 'openasar-migration'
        ? 'migrate-openasar'
        : inspection.topology === 'aerisar' || inspection.topology === 'combined'
          ? 'update'
          : 'install';

    const targetFile = inspection.targetRelativeFile;
    const targetPath = path.join(resourcesDir, targetFile);
    const previousTargetKind =
      targetFile === '_app.asar'
        ? (inspection.underscoreAppAsar?.kind ?? null)
        : (inspection.appAsar?.kind ?? null);

    let preservedMode: number | null = null;
    try {
      const targetStat = await fs.lstat(targetPath);
      if (targetStat.isSymbolicLink()) {
        return err(
          createAerisarError(
            'PATH_TRAVERSAL_REJECTED',
            `Refusing symlinked target "${targetFile}"`,
          ),
        );
      }
      preservedMode = targetStat.mode;
    } catch (cause: unknown) {
      return err(
        createAerisarError('IO_FAILED', `Failed to stat installation target "${targetFile}"`, {
          cause,
        }),
      );
    }

    const startedAt = now().toISOString();
    const preInstallRel = `${TX_DIR_NAME}/pre-install-${txId}.asar`;
    const stagedRel = `${TX_DIR_NAME}/stage-${txId}.asar`;

    let journal: TransactionJournal = {
      schemaVersion: 1,
      txId,
      operation,
      phase: 'prepared',
      targetFile,
      sourceTopology: inspection.topology,
      previousTargetKind,
      expectedTargetSha256: releaseArtifact.sha256,
      preInstallBackupRelativePath: preInstallRel,
      preInstallBackupSha256: null,
      stagedRelativePath: stagedRel,
      stockBackupSha256: null,
      preservedMode,
      startedAt,
      updatedAt: startedAt,
    };

    const writeInitJournal = await writeJournal(txDir, journal);
    if (!writeInitJournal.ok) {
      return writeInitJournal;
    }

    // 6. Ensure immutable stock-baseline backup (`aerisar-stock.asar`) on same filesystem
    const stockBackupPath = path.join(resourcesDir, STOCK_BACKUP_FILENAME);
    let stockBackupSha256: string;
    let stockBackupSize: number;

    if (stockSourceRel !== STOCK_BACKUP_FILENAME) {
      const stagedStockRes = await copyFileSyncedVerified(stockSourceAbs, stockBackupPath);
      if (!stagedStockRes.ok) {
        await writeJournal(txDir, {
          ...journal,
          phase: 'rolled-back',
          updatedAt: now().toISOString(),
          failureReason: stagedStockRes.error.message,
        });
        return stagedStockRes;
      }
      stockBackupSha256 = stagedStockRes.value.sha256;
      stockBackupSize = stagedStockRes.value.byteLength;
    } else {
      const existingStockMeta = await computeFileSha256AndSize(stockBackupPath);
      if (!existingStockMeta.ok) {
        return existingStockMeta;
      }
      stockBackupSha256 = existingStockMeta.value.sha256;
      stockBackupSize = existingStockMeta.value.byteLength;
    }

    if (options.faultHooks?.afterStockBackup !== undefined) {
      try {
        await options.faultHooks.afterStockBackup();
      } catch (cause: unknown) {
        await writeJournal(txDir, {
          ...journal,
          stockBackupSha256,
          phase: 'rolled-back',
          updatedAt: now().toISOString(),
          failureReason: 'Fault after stock backup',
        });
        return err(createAerisarError('TRANSACTION_FAILED', 'Fault after stock backup', { cause }));
      }
    }

    // 7. Create verified pre-install backup of the exact target file being replaced
    const preInstallAbs = path.join(resourcesDir, preInstallRel);
    const preInstallCopy = await copyFileSyncedVerified(targetPath, preInstallAbs);
    if (!preInstallCopy.ok) {
      await writeJournal(txDir, {
        ...journal,
        stockBackupSha256,
        phase: 'rolled-back',
        updatedAt: now().toISOString(),
        failureReason: preInstallCopy.error.message,
      });
      return preInstallCopy;
    }

    journal = {
      ...journal,
      phase: 'backed-up',
      stockBackupSha256,
      preInstallBackupSha256: preInstallCopy.value.sha256,
      updatedAt: now().toISOString(),
    };
    const backedUpJournalRes = await writeJournal(txDir, journal);
    if (!backedUpJournalRes.ok) {
      return backedUpJournalRes;
    }

    const existingCatalog = await readBackupCatalog(txDir);
    const catalogAfterBackup: BackupCatalog = {
      schemaVersion: 1,
      stockBaseline: existingCatalog.stockBaseline ?? {
        role: 'stock-baseline',
        filename: STOCK_BACKUP_FILENAME,
        sha256: stockBackupSha256,
        byteLength: stockBackupSize,
        hostVersion: inspection.hostVersion,
        sourceFile: stockSourceRel,
        recordedAt: now().toISOString(),
      },
      lastKnownGood: existingCatalog.lastKnownGood,
    };
    const writeCatalog1 = await writeBackupCatalog(txDir, catalogAfterBackup);
    if (!writeCatalog1.ok) {
      return writeCatalog1;
    }

    if (options.faultHooks?.afterPreInstallBackup !== undefined) {
      try {
        await options.faultHooks.afterPreInstallBackup();
      } catch (cause: unknown) {
        await rollbackTargetFromBackup(
          resourcesDir,
          txDir,
          journal,
          now(),
          'Fault after pre-install backup',
        );
        return err(
          createAerisarError('TRANSACTION_FAILED', 'Fault after pre-install backup', { cause }),
        );
      }
    }

    // 8. Stage Aerisar app.asar on the SAME filesystem (`resourcesDir/.aerisar-tx/`)
    const stagedAbs = path.join(resourcesDir, stagedRel);
    const releaseAsarPath = path.join(releaseDir, 'app.asar');
    const stageRes = await copyFileSyncedVerified(
      releaseAsarPath,
      stagedAbs,
      releaseArtifact.sha256,
    );
    if (!stageRes.ok) {
      await rollbackTargetFromBackup(resourcesDir, txDir, journal, now(), stageRes.error.message);
      return stageRes;
    }

    journal = {
      ...journal,
      phase: 'staged',
      updatedAt: now().toISOString(),
    };
    const stagedJournalRes = await writeJournal(txDir, journal);
    if (!stagedJournalRes.ok) {
      return stagedJournalRes;
    }

    if (options.faultHooks?.afterStage !== undefined) {
      try {
        await options.faultHooks.afterStage(stagedAbs);
      } catch (cause: unknown) {
        await rollbackTargetFromBackup(resourcesDir, txDir, journal, now(), 'Fault after staging');
        return err(createAerisarError('TRANSACTION_FAILED', 'Fault after staging', { cause }));
      }
    }

    // 9. Atomic same-filesystem swap + permission preservation
    if (options.faultHooks?.beforeSwap !== undefined) {
      try {
        await options.faultHooks.beforeSwap(stagedAbs, targetPath);
      } catch (cause: unknown) {
        await rollbackTargetFromBackup(resourcesDir, txDir, journal, now(), 'Fault before swap');
        return err(createAerisarError('TRANSACTION_FAILED', 'Fault before atomic swap', { cause }));
      }
    }

    const swapRes = await tryCatchAsync(
      async () => {
        await fs.rename(stagedAbs, targetPath);
        await restoreModeBestEffort(targetPath, preservedMode);
      },
      (cause) =>
        createAerisarError('TRANSACTION_FAILED', `Failed replacing "${targetFile}"`, {
          cause,
          metadata: { code: getErrCode(cause) },
        }),
    );
    if (!swapRes.ok) {
      await rollbackTargetFromBackup(resourcesDir, txDir, journal, now(), swapRes.error.message);
      return swapRes;
    }

    journal = {
      ...journal,
      phase: 'swapped',
      stagedRelativePath: null,
      updatedAt: now().toISOString(),
    };
    const swappedJournalRes = await writeJournal(txDir, journal);
    if (!swappedJournalRes.ok) {
      await rollbackTargetFromBackup(
        resourcesDir,
        txDir,
        journal,
        now(),
        swappedJournalRes.error.message,
      );
      return swappedJournalRes;
    }

    if (options.faultHooks?.afterSwapBeforeVerify !== undefined) {
      try {
        await options.faultHooks.afterSwapBeforeVerify(targetPath);
      } catch (cause: unknown) {
        await rollbackTargetFromBackup(
          resourcesDir,
          txDir,
          journal,
          now(),
          'Fault after swap before verification',
        );
        return err(
          createAerisarError('TRANSACTION_FAILED', 'Fault after swap before verification', {
            cause,
          }),
        );
      }
    }

    // 10. Post-install verification on disk (checksum, ASAR header, non-recursive backup, final topology)
    const installedMeta = await computeFileSha256AndSize(targetPath);
    if (!installedMeta.ok || installedMeta.value.sha256 !== releaseArtifact.sha256) {
      const reason = 'Post-install checksum verification failed on swapped target';
      await rollbackTargetFromBackup(resourcesDir, txDir, journal, now(), reason);
      return err(createAerisarError('INTEGRITY_MISMATCH', reason));
    }

    const indexCheck = await readAsarIndex(targetPath);
    if (!indexCheck.ok || !indexCheck.value.byPath.has('aerisar-manifest.json')) {
      const reason = 'Post-install ASAR index check failed';
      await rollbackTargetFromBackup(resourcesDir, txDir, journal, now(), reason);
      return err(createAerisarError('INTEGRITY_MISMATCH', reason));
    }

    const postInspectRes = await inspectInstallationTopology(resourcesDir, { platform });
    if (
      !postInspectRes.ok ||
      (postInspectRes.value.topology !== 'aerisar' &&
        postInspectRes.value.topology !== 'combined') ||
      postInspectRes.value.stockBackupStatus !== 'present-valid'
    ) {
      const reason =
        'Post-install topology verification did not produce a valid Aerisar/combined state';
      await rollbackTargetFromBackup(resourcesDir, txDir, journal, now(), reason);
      return err(createAerisarError('INTEGRITY_MISMATCH', reason));
    }

    journal = {
      ...journal,
      phase: 'verified',
      updatedAt: now().toISOString(),
    };
    const verifiedJournalRes = await writeJournal(txDir, journal);
    if (!verifiedJournalRes.ok) {
      return verifiedJournalRes;
    }

    if (options.faultHooks?.afterVerifyBeforeCommit !== undefined) {
      try {
        await options.faultHooks.afterVerifyBeforeCommit();
      } catch (cause: unknown) {
        await rollbackTargetFromBackup(
          resourcesDir,
          txDir,
          journal,
          now(),
          'Fault after verification before commit',
        );
        return err(
          createAerisarError('TRANSACTION_FAILED', 'Fault before final commit', { cause }),
        );
      }
    }

    // 11. Promote verified target to `last-known-good` backup safely via staging + previous backup
    // so an update failure never destroys the prior known-good recovery archive or catalog.
    const lkgAbs = path.join(txDir, LAST_KNOWN_GOOD_FILENAME);
    const lkgStagedAbs = path.join(txDir, `${LAST_KNOWN_GOOD_FILENAME}.${txId}.stage`);
    const lkgPrevAbs = path.join(txDir, `${LAST_KNOWN_GOOD_FILENAME}.${txId}.prev`);
    const lkgCopy = await copyFileSyncedVerified(targetPath, lkgStagedAbs, releaseArtifact.sha256);
    if (!lkgCopy.ok) {
      await fs.rm(lkgStagedAbs, { force: true }).catch(() => undefined);
      await rollbackTargetFromBackup(
        resourcesDir,
        txDir,
        journal,
        now(),
        `Failed staging last-known-good backup: ${lkgCopy.error.message}`,
      );
      return lkgCopy;
    }

    let hadPreviousLkg = false;
    try {
      const prevLkgStat = await fs.lstat(lkgAbs);
      if (prevLkgStat.isSymbolicLink() || !prevLkgStat.isFile()) {
        await fs.rm(lkgStagedAbs, { force: true }).catch(() => undefined);
        await rollbackTargetFromBackup(
          resourcesDir,
          txDir,
          journal,
          now(),
          'Refusing symlinked or non-file last-known-good backup target',
        );
        return err(
          createAerisarError(
            'PATH_TRAVERSAL_REJECTED',
            'Refusing symlinked or non-file last-known-good backup target',
          ),
        );
      }
      await fs.rename(lkgAbs, lkgPrevAbs);
      hadPreviousLkg = true;
    } catch (cause: unknown) {
      if (getErrCode(cause) !== 'ENOENT') {
        await fs.rm(lkgStagedAbs, { force: true }).catch(() => undefined);
        await rollbackTargetFromBackup(
          resourcesDir,
          txDir,
          journal,
          now(),
          'Failed preserving previous last-known-good backup',
        );
        return err(
          createAerisarError('TRANSACTION_FAILED', 'Failed preserving previous LKG backup', {
            cause,
          }),
        );
      }
    }

    const restorePreviousLkg = async (): Promise<void> => {
      await fs.rm(lkgStagedAbs, { force: true }).catch(() => undefined);
      if (hadPreviousLkg) {
        await fs.rename(lkgPrevAbs, lkgAbs).catch(() => undefined);
      } else {
        await fs.rm(lkgAbs, { force: true }).catch(() => undefined);
      }
      await writeBackupCatalog(txDir, catalogAfterBackup).catch(() => undefined);
    };

    try {
      await fs.rename(lkgStagedAbs, lkgAbs);
    } catch (cause: unknown) {
      await restorePreviousLkg();
      await rollbackTargetFromBackup(
        resourcesDir,
        txDir,
        journal,
        now(),
        'Failed promoting staged last-known-good backup',
      );
      return err(
        createAerisarError('TRANSACTION_FAILED', 'Failed promoting staged LKG backup', { cause }),
      );
    }

    const writeLkgCatalog = await writeBackupCatalog(txDir, {
      schemaVersion: 1,
      stockBaseline: catalogAfterBackup.stockBaseline,
      lastKnownGood: {
        role: 'last-known-good',
        filename: `${TX_DIR_NAME}/${LAST_KNOWN_GOOD_FILENAME}`,
        sha256: lkgCopy.value.sha256,
        byteLength: lkgCopy.value.byteLength,
        version: releaseManifest.version,
        targetFile,
        recordedAt: now().toISOString(),
      },
    });
    if (!writeLkgCatalog.ok) {
      await restorePreviousLkg();
      await rollbackTargetFromBackup(
        resourcesDir,
        txDir,
        journal,
        now(),
        `Failed persisting last-known-good backup catalog: ${writeLkgCatalog.error.message}`,
      );
      return writeLkgCatalog;
    }

    journal = {
      ...journal,
      phase: 'committed',
      updatedAt: now().toISOString(),
    };
    const commitRes = await writeJournal(txDir, journal);
    if (!commitRes.ok) {
      await restorePreviousLkg();
      await rollbackTargetFromBackup(
        resourcesDir,
        txDir,
        journal,
        now(),
        `Failed committing transaction journal: ${commitRes.error.message}`,
      );
      return commitRes;
    }

    if (hadPreviousLkg) {
      await fs.rm(lkgPrevAbs, { force: true }).catch(() => undefined);
    }

    // Remove per-transaction pre-install snapshot once committed & last-known-good is stored
    // so repeated updates do not accumulate unbounded ASAR copies in .aerisar-tx/.
    if (journal.preInstallBackupRelativePath !== null) {
      await fs
        .rm(path.join(resourcesDir, journal.preInstallBackupRelativePath), { force: true })
        .catch(() => undefined);
    }

    return ok({
      txId,
      operation,
      targetFile,
      previousTopology: inspection.topology,
      finalTopology: postInspectRes.value.topology,
      installedSha256: installedMeta.value.sha256,
      stockBackupSha256,
      journal,
      inspection: postInspectRes.value,
    });
  } finally {
    await lock.release();
  }
}

export async function recoverPendingTransaction(options: {
  readonly resourcesDir: string;
  readonly allowLiveHost?: boolean;
  readonly platform?: SupportedPlatform;
  readonly staleLockMaxAgeMs?: number;
  readonly now?: () => Date;
}): Promise<Result<RecoveryTransactionResult, AerisarError>> {
  const now = options.now ?? (() => new Date());
  const platform: SupportedPlatform =
    options.platform ??
    (process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin'
      ? process.platform
      : 'win32');

  const safeResourcesRes = await resolveSafeDirectoryPath(options.resourcesDir, {
    forbidLiveDiscord: options.allowLiveHost !== true,
    checkExistingFiles: ['app.asar', '_app.asar', STOCK_BACKUP_FILENAME, TX_DIR_NAME],
  });
  if (!safeResourcesRes.ok) {
    return safeResourcesRes;
  }
  const resourcesDir = safeResourcesRes.value;
  const txDir = path.join(resourcesDir, TX_DIR_NAME);

  let clearedStaleLock = false;
  const lockPath = path.join(txDir, LOCK_FILE_NAME);
  try {
    const lockStat = await fs.lstat(lockPath);
    if (lockStat.isSymbolicLink()) {
      return err(createAerisarError('PATH_TRAVERSAL_REJECTED', 'Refusing symlinked lockfile'));
    }
    const rawLock = await fs.readFile(lockPath, 'utf8');
    const parsed: unknown = JSON.parse(rawLock);
    if (isPlainObject(parsed)) {
      const lockPid = typeof parsed['pid'] === 'number' ? parsed['pid'] : -1;
      const lockTimeMs = typeof parsed['acquiredAtMs'] === 'number' ? parsed['acquiredAtMs'] : 0;
      const maxAge = options.staleLockMaxAgeMs ?? DEFAULT_STALE_LOCK_MS;
      const isAgeStale = lockTimeMs > 0 && now().getTime() - lockTimeMs > maxAge;
      const pidDead = lockPid > 0 && lockPid !== process.pid && !isPidAlive(lockPid);
      // Never break a lock while its owner PID is alive (even if elapsed time > staleLockMaxAgeMs).
      const canReclaimLock = pidDead || (lockPid <= 0 && isAgeStale);
      if (canReclaimLock) {
        await fs.rm(lockPath, { force: true });
        clearedStaleLock = true;
      } else {
        return err(
          createAerisarError(
            'LOCK_CONTENTION',
            'Cannot run transaction recovery while an active install lock is held',
          ),
        );
      }
    }
  } catch (cause: unknown) {
    if (getErrCode(cause) !== 'ENOENT') {
      await fs.rm(lockPath, { force: true }).catch(() => undefined);
      clearedStaleLock = true;
    }
  }

  // Clean stray *.stage / *.tmp artifacts inside .aerisar-tx
  let cleanedStaging = false;
  try {
    const txFiles = await fs.readdir(txDir);
    for (const file of txFiles) {
      if (file.endsWith('.stage') || file.endsWith('.tmp') || file.startsWith('stage-')) {
        await fs.rm(path.join(txDir, file), { force: true });
        cleanedStaging = true;
      }
    }
  } catch (cause: unknown) {
    if (getErrCode(cause) !== 'ENOENT') {
      return err(
        createAerisarError('IO_FAILED', 'Failed scanning transaction directory', { cause }),
      );
    }
  }

  const journalRaw = await readJsonFileSafe(path.join(txDir, JOURNAL_FILE_NAME));
  if (!journalRaw.ok) {
    return journalRaw;
  }
  if (journalRaw.value !== null && parseJournalObject(journalRaw.value) === null) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        'Transaction journal contains invalid or untrusted fields',
      ),
    );
  }
  const journal = journalRaw.value !== null ? parseJournalObject(journalRaw.value) : null;

  if (journal === null || journal.phase === 'committed' || journal.phase === 'rolled-back') {
    const inspectAfter = await inspectInstallationTopology(resourcesDir, { platform });
    if (!inspectAfter.ok) {
      return inspectAfter;
    }
    return ok({
      recovered: cleanedStaging || clearedStaleLock,
      actionTaken: cleanedStaging ? 'cleaned-staging' : 'none',
      clearedStaleLock,
      finalTopology: inspectAfter.value.topology,
      details:
        cleanedStaging || clearedStaleLock
          ? 'Cleaned transient transaction artifacts with no interrupted swap pending'
          : 'No pending or interrupted transaction found',
    });
  }

  // Transaction was interrupted before commit; restore safest verified backup
  const targetPath = path.join(resourcesDir, journal.targetFile);
  let actionTaken: RecoveryTransactionResult['actionTaken'] = 'cleaned-staging';
  let details = `Recovered interrupted transaction ${journal.txId} from phase "${journal.phase}"`;

  const tryRestoreCandidate = async (
    candidateRelativePath: string,
    expectedSha256: string | null,
    requireStock: boolean,
  ): Promise<boolean> => {
    try {
      const safeCandidate = await assertNoSymlinkFileInside(resourcesDir, candidateRelativePath);
      if (!safeCandidate.ok) {
        return false;
      }
      const candidatePath = safeCandidate.value;
      const st = await fs.lstat(candidatePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return false;
      }
      const asarCheck = await readAsarIndex(candidatePath);
      if (!asarCheck.ok) {
        return false;
      }
      if (requireStock) {
        const cls = await classifyAsarFile(candidatePath);
        if (cls.kind !== 'stock') {
          return false;
        }
      }
      const tmpRestore = path.join(resourcesDir, `${journal.targetFile}.recover.tmp`);
      const copyRes = await copyFileSyncedVerified(
        candidatePath,
        tmpRestore,
        expectedSha256 ?? undefined,
      );
      if (!copyRes.ok) {
        return false;
      }
      await fs.rename(tmpRestore, targetPath);
      await restoreModeBestEffort(targetPath, journal.preservedMode);
      return true;
    } catch {
      return false;
    }
  };

  let restored = false;
  if (journal.preInstallBackupRelativePath !== null) {
    if (
      await tryRestoreCandidate(
        journal.preInstallBackupRelativePath,
        journal.preInstallBackupSha256,
        false,
      )
    ) {
      restored = true;
      actionTaken = 'restored-pre-install';
      details = `Restored pre-install backup after interruption in phase "${journal.phase}"`;
    }
  }

  if (!restored) {
    const catalog = await readBackupCatalog(txDir);
    if (catalog.lastKnownGood !== null) {
      if (
        await tryRestoreCandidate(
          catalog.lastKnownGood.filename,
          catalog.lastKnownGood.sha256,
          false,
        )
      ) {
        restored = true;
        actionTaken = 'restored-last-known-good';
        details = 'Restored verified last-known-good backup after pre-install backup unavailable';
      }
    }
  }

  if (!restored) {
    if (await tryRestoreCandidate(STOCK_BACKUP_FILENAME, journal.stockBackupSha256, true)) {
      restored = true;
      actionTaken = 'restored-stock-baseline';
      details = 'Restored verified stock baseline backup';
    }
  }

  if (!restored && (journal.phase === 'swapped' || journal.phase === 'verified')) {
    return err(
      createAerisarError(
        'TRANSACTION_FAILED',
        'Interrupted swap cannot be rolled back: all candidate backups failed integrity verification',
      ),
    );
  }

  await writeJournal(txDir, {
    ...journal,
    phase: 'rolled-back',
    stagedRelativePath: null,
    updatedAt: now().toISOString(),
    failureReason: details,
  });

  const finalInspect = await inspectInstallationTopology(resourcesDir, { platform });
  if (!finalInspect.ok) {
    return finalInspect;
  }

  return ok({
    recovered: true,
    actionTaken,
    clearedStaleLock,
    finalTopology: finalInspect.value.topology,
    details,
  });
}

export async function uninstallAerisar(
  options: UninstallTransactionOptions,
): Promise<Result<UninstallTransactionResult, AerisarError>> {
  const now = options.now ?? (() => new Date());
  const platform: SupportedPlatform =
    options.platform ??
    (process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin'
      ? process.platform
      : 'win32');

  const safeResourcesRes = await resolveSafeDirectoryPath(options.resourcesDir, {
    forbidLiveDiscord: options.allowLiveHost !== true,
    checkExistingFiles: ['app.asar', '_app.asar', STOCK_BACKUP_FILENAME, TX_DIR_NAME],
  });
  if (!safeResourcesRes.ok) {
    return safeResourcesRes;
  }
  const resourcesDir = safeResourcesRes.value;
  const txDir = path.join(resourcesDir, TX_DIR_NAME);
  await fs.mkdir(txDir, { recursive: true });

  const txId = randomUUID();
  const lockRes = await acquireTransactionLock(
    txDir,
    txId,
    now(),
    options.staleLockMaxAgeMs ?? DEFAULT_STALE_LOCK_MS,
  );
  if (!lockRes.ok) {
    return lockRes;
  }
  const lock = lockRes.value;
  let cleanupEmptyTxDir = false;

  try {
    const inspectRes = await inspectInstallationTopology(resourcesDir, { platform });
    if (!inspectRes.ok) {
      return inspectRes;
    }
    const inspection = inspectRes.value;

    if (inspection.topology !== 'aerisar' && inspection.topology !== 'combined') {
      return err(
        createAerisarError(
          'UNSUPPORTED_TOPOLOGY',
          `Cannot uninstall Aerisar from non-Aerisar topology "${inspection.topology}"`,
        ),
      );
    }

    if (inspection.stockBackupStatus !== 'present-valid') {
      return err(
        createAerisarError(
          'INTEGRITY_MISMATCH',
          `Cannot safely uninstall Aerisar: ${STOCK_BACKUP_FILENAME} is ${inspection.stockBackupStatus}`,
        ),
      );
    }

    const stockPath = path.join(resourcesDir, STOCK_BACKUP_FILENAME);
    const stockMeta = await computeFileSha256AndSize(stockPath);
    if (!stockMeta.ok) {
      return stockMeta;
    }

    // Verify expected catalog SHA if recorded
    const catalog = await readBackupCatalog(txDir);
    if (catalog.stockBaseline !== null && catalog.stockBaseline.sha256 !== stockMeta.value.sha256) {
      return err(
        createAerisarError(
          'INTEGRITY_MISMATCH',
          'Stock baseline checksum disagrees with backup catalog',
        ),
      );
    }

    const targetFile: 'app.asar' | '_app.asar' =
      inspection.topology === 'combined' ? '_app.asar' : 'app.asar';
    const targetPath = path.join(resourcesDir, targetFile);
    const targetStat = await fs.lstat(targetPath);
    const preservedMode = targetStat.mode;

    const stagedRestore = path.join(resourcesDir, `.uninstall-${txId}.asar.tmp`);
    const stageRes = await copyFileSyncedVerified(stockPath, stagedRestore, stockMeta.value.sha256);
    if (!stageRes.ok) {
      return stageRes;
    }

    if (options.faultHooks?.beforeSwap !== undefined) {
      try {
        await options.faultHooks.beforeSwap(stagedRestore, targetPath);
      } catch (cause: unknown) {
        await fs.rm(stagedRestore, { force: true }).catch(() => undefined);
        return err(
          createAerisarError('TRANSACTION_FAILED', 'Uninstall fault before swap', { cause }),
        );
      }
    }

    const swapRes = await tryCatchAsync(
      async () => {
        await fs.rename(stagedRestore, targetPath);
        await restoreModeBestEffort(targetPath, preservedMode);
      },
      (cause) => createAerisarError('TRANSACTION_FAILED', 'Failed restoring stock ASAR', { cause }),
    );
    if (!swapRes.ok) {
      await fs.rm(stagedRestore, { force: true }).catch(() => undefined);
      return swapRes;
    }

    if (options.faultHooks?.afterSwapBeforeVerify !== undefined) {
      try {
        await options.faultHooks.afterSwapBeforeVerify(targetPath);
      } catch (cause: unknown) {
        return err(
          createAerisarError('TRANSACTION_FAILED', 'Uninstall fault before verification', {
            cause,
          }),
        );
      }
    }

    const restoredCheck = await computeFileSha256AndSize(targetPath);
    if (!restoredCheck.ok || restoredCheck.value.sha256 !== stockMeta.value.sha256) {
      return err(
        createAerisarError(
          'INTEGRITY_MISMATCH',
          'Restored stock ASAR checksum verification failed after uninstall swap',
        ),
      );
    }

    const expectedTopology: HostTopologyKind = targetFile === '_app.asar' ? 'vencord' : 'stock';
    const postInspect = await inspectInstallationTopology(resourcesDir, { platform });
    if (!postInspect.ok) {
      return postInspect;
    }
    if (postInspect.value.topology !== expectedTopology) {
      return err(
        createAerisarError(
          'INTEGRITY_MISMATCH',
          `Post-uninstall topology resolved to "${postInspect.value.topology}" instead of "${expectedTopology}"`,
        ),
      );
    }

    // Preserve stock backup and transaction metadata until all post-swap checks succeed.
    await fs.rm(stockPath, { force: true });
    if (options.cleanupTransactionMetadata !== false) {
      try {
        const txEntries = await fs.readdir(txDir);
        for (const entry of txEntries) {
          if (entry !== LOCK_FILE_NAME) {
            await fs.rm(path.join(txDir, entry), { recursive: true, force: true });
          }
        }
        cleanupEmptyTxDir = true;
      } catch {
        // Ignore non-fatal metadata cleanup errors after verified stock restoration
      }
    }

    return ok({
      txId,
      restoredTargetFile: targetFile,
      restoredSha256: stockMeta.value.sha256,
      preservedVencord: targetFile === '_app.asar',
      finalTopology: postInspect.value.topology,
    });
  } finally {
    await lock.release();
    if (cleanupEmptyTxDir) {
      await fs.rmdir(txDir).catch(() => undefined);
    }
  }
}

export interface HostUpdateReconcileOptions {
  /** Explicit maintainer/user opt-in to mutate a real Discord installation. Default false. */
  readonly allowLiveHost?: boolean;
  readonly nextResourcesDir: string;
  readonly nextModulesDir?: string;
  readonly releaseDir: string;
  readonly platform?: SupportedPlatform;
  readonly staleLockMaxAgeMs?: number;
  readonly enforceHostVersionMatch?: boolean;
  readonly now?: () => Date;
}

export interface HostUpdateReconcileResult {
  readonly action: 'persisted' | 'already-present' | 'deferred-stock';
  readonly topologyBefore: HostTopologyKind;
  readonly topologyAfter: HostTopologyKind;
  readonly reason: string;
  readonly transactionResult?: InstallTransactionResult;
}

/**
 * Reconciles Aerisar persistence after Discord host updates (`app-X` -> `app-Y`), safely handling
 * concurrent or prior Vencord persistence without overwriting Vencord or creating duplicate wrappers.
 */
export async function reconcileHostUpdate(
  options: HostUpdateReconcileOptions,
): Promise<Result<HostUpdateReconcileResult, AerisarError>> {
  const safeNext = await resolveSafeDirectoryPath(options.nextResourcesDir, {
    forbidLiveDiscord: options.allowLiveHost !== true,
  });
  if (!safeNext.ok) {
    return safeNext;
  }
  const nextResourcesDir = safeNext.value;

  const inspectRes = await inspectInstallationTopology(
    nextResourcesDir,
    options.platform !== undefined ? { platform: options.platform } : {},
  );
  if (!inspectRes.ok) {
    return inspectRes;
  }
  const before = inspectRes.value;

  if (before.topology === 'unknown') {
    return ok({
      action: 'deferred-stock',
      topologyBefore: 'unknown',
      topologyAfter: 'unknown',
      reason: `Skipped host update persistence: unknown topology (${before.reasons.join('; ')})`,
    });
  }

  if (options.nextModulesDir !== undefined) {
    const coreProbe = await probeOfflineDesktopCoreModule(options.nextModulesDir);
    if (coreProbe.status === 'invalid') {
      return ok({
        action: 'deferred-stock',
        topologyBefore: before.topology,
        topologyAfter: before.topology,
        reason: `Deferred persistence to keep stock behavior: invalid desktopCore contract (${coreProbe.reasons.join('; ')})`,
      });
    }
  }

  if (
    (before.topology === 'aerisar' || before.topology === 'combined') &&
    before.stockBackupStatus === 'present-valid'
  ) {
    return ok({
      action: 'already-present',
      topologyBefore: before.topology,
      topologyAfter: before.topology,
      reason: `Aerisar already persisted cleanly in ${before.topology} topology`,
    });
  }

  const installRes = await installOrUpdateAerisar({
    ...(options.allowLiveHost === true ? { allowLiveHost: true } : {}),
    resourcesDir: nextResourcesDir,
    releaseDir: options.releaseDir,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.staleLockMaxAgeMs !== undefined
      ? { staleLockMaxAgeMs: options.staleLockMaxAgeMs }
      : {}),
    ...(options.enforceHostVersionMatch !== undefined
      ? { enforceHostVersionMatch: options.enforceHostVersionMatch }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  if (!installRes.ok) {
    if (
      installRes.error.code === 'UNSUPPORTED_TOPOLOGY' ||
      installRes.error.code === 'LOCK_CONTENTION'
    ) {
      return ok({
        action: 'deferred-stock',
        topologyBefore: before.topology,
        topologyAfter: before.topology,
        reason: `Deferred persistence to keep stock behavior: ${installRes.error.message}`,
      });
    }
    return installRes;
  }

  return ok({
    action: 'persisted',
    topologyBefore: before.topology,
    topologyAfter: installRes.value.finalTopology,
    reason: `Persisted Aerisar onto updated host as ${installRes.value.finalTopology} (${installRes.value.targetFile})`,
    transactionResult: installRes.value,
  });
}

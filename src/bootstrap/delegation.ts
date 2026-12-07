import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getRawFs, type RawFsModule } from '../compatibility/asar-reader.ts';
import {
  classifyAsarFile,
  classifyAsarFileSync,
  STOCK_BACKUP_FILENAME,
} from '../compatibility/topology.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, tryCatch, tryCatchAsync, type Result } from '../contracts/result.ts';
import type { RingBufferLogger } from '../logging/logger.ts';
import { validateSafeRelativeFilename } from '../packaging/checksums.ts';

export interface ResolvedStockTarget {
  readonly stockAsarPath: string;
  readonly mainEntry: string;
  readonly resolvedEntryPath: string;
  readonly electronVersionHint: string | null;
  readonly entryCount: number;
}

export interface DelegationRuntimeAdapter {
  readonly setAppPath?: (appPath: string) => void;
  readonly setMainModuleFilename?: (filename: string) => void;
  readonly loadEntry: (entryPath: string) => unknown;
}

export interface ResolveStockTargetOptions {
  readonly resourcesDir?: string;
  readonly explicitStockAsarPath?: string;
  readonly currentAsarPath?: string;
  readonly rawFs?: RawFsModule;
}

export async function resolveAndValidateStockTarget(
  options: ResolveStockTargetOptions,
): Promise<Result<ResolvedStockTarget, AerisarError>> {
  const rawFs = options.rawFs ?? getRawFs();
  const candidatePath =
    options.explicitStockAsarPath ??
    (options.resourcesDir !== undefined
      ? path.join(options.resourcesDir, STOCK_BACKUP_FILENAME)
      : undefined);

  if (candidatePath === undefined || candidatePath.length === 0) {
    return err(
      createAerisarError(
        'BOOTSTRAP_FAILED',
        'No stock ASAR delegation target or resourcesDir provided',
      ),
    );
  }

  if (candidatePath.includes('\0')) {
    return err(createAerisarError('PATH_TRAVERSAL_REJECTED', 'Stock ASAR path contains NUL byte'));
  }

  const resolvedCandidate = path.resolve(candidatePath);
  const statRes = await tryCatchAsync(
    () => rawFs.promises.lstat(resolvedCandidate),
    (cause) =>
      createAerisarError('BOOTSTRAP_FAILED', 'Stock ASAR delegation target does not exist', {
        cause,
      }),
  );
  if (!statRes.ok) {
    return statRes;
  }
  if (statRes.value.isSymbolicLink()) {
    return err(
      createAerisarError(
        'PATH_TRAVERSAL_REJECTED',
        'Refusing symlinked stock ASAR delegation target',
      ),
    );
  }
  if (!statRes.value.isFile()) {
    return err(
      createAerisarError('BOOTSTRAP_FAILED', 'Stock ASAR delegation target is not a regular file'),
    );
  }

  if (options.currentAsarPath !== undefined) {
    const currentReal = await tryCatchAsync(
      () => fs.realpath(path.resolve(options.currentAsarPath ?? '')),
      (cause) => createAerisarError('IO_FAILED', 'Failed resolving current ASAR path', { cause }),
    );
    const targetReal = await tryCatchAsync(
      () => fs.realpath(resolvedCandidate),
      (cause) =>
        createAerisarError('IO_FAILED', 'Failed resolving target stock ASAR path', { cause }),
    );
    if (currentReal.ok && targetReal.ok && currentReal.value === targetReal.value) {
      return err(
        createAerisarError(
          'RECURSIVE_DELEGATION_REJECTED',
          'Refusing recursive bootstrap delegation back into current Aerisar archive',
        ),
      );
    }
  }

  const classification = await classifyAsarFile(resolvedCandidate, rawFs);
  if (classification.kind === 'aerisar' || classification.kind === 'vencord-wrapper') {
    return err(
      createAerisarError(
        'RECURSIVE_DELEGATION_REJECTED',
        `Refusing recursive delegation into "${classification.kind}" archive`,
      ),
    );
  }

  if (classification.kind !== 'stock') {
    return err(
      createAerisarError(
        'BOOTSTRAP_FAILED',
        `Delegation target is not a verified stock Discord archive (detected: ${classification.kind})`,
      ),
    );
  }

  if (classification.mainEntry === null) {
    return err(
      createAerisarError('INTEGRITY_MISMATCH', 'Stock ASAR package.json missing "main" entry'),
    );
  }

  const safeMain = validateSafeRelativeFilename(classification.mainEntry.replace(/^\.\//, ''));
  if (!safeMain.ok) {
    return safeMain;
  }

  return ok({
    stockAsarPath: resolvedCandidate,
    mainEntry: safeMain.value,
    resolvedEntryPath: path.join(resolvedCandidate, safeMain.value),
    electronVersionHint: classification.electronVersionHint,
    entryCount: classification.entryCount,
  });
}

export interface DelegationExecutionOutcome {
  readonly delegated: true;
  readonly stockAsarPath: string;
  readonly resolvedEntryPath: string;
  readonly exportedResult: unknown;
}

export function delegateToStockTarget(
  target: ResolvedStockTarget,
  adapter: DelegationRuntimeAdapter,
  logger: RingBufferLogger,
): Result<DelegationExecutionOutcome, AerisarError> {
  if (adapter.setAppPath !== undefined) {
    const appPathRes = tryCatch(
      () => {
        adapter.setAppPath?.(target.stockAsarPath);
      },
      (cause) =>
        createAerisarError(
          'BOOTSTRAP_FAILED',
          'Failed updating Electron appPath before delegation',
          {
            cause,
          },
        ),
    );
    if (!appPathRes.ok) {
      return appPathRes;
    }
  }

  if (adapter.setMainModuleFilename !== undefined) {
    const mainFilenameRes = tryCatch(
      () => {
        adapter.setMainModuleFilename?.(target.resolvedEntryPath);
      },
      (cause) =>
        createAerisarError(
          'BOOTSTRAP_FAILED',
          'Failed updating main module filename before delegation',
          { cause },
        ),
    );
    if (!mainFilenameRes.ok) {
      return mainFilenameRes;
    }
  }

  const execRes = tryCatch(
    () => adapter.loadEntry(target.resolvedEntryPath),
    (cause) =>
      createAerisarError('BOOTSTRAP_FAILED', 'Stock ASAR entry delegation threw during startup', {
        cause,
      }),
  );
  if (!execRes.ok) {
    logger.error('bootstrap', 'Stock ASAR delegation failed', {
      code: execRes.error.code,
      cause: execRes.error.causeMessage ?? execRes.error.message,
    });
    return execRes;
  }

  logger.info('bootstrap', 'Delegated startup cleanly to preserved stock ASAR entry', {
    mainEntry: target.mainEntry,
    electronVersionHint: target.electronVersionHint,
  });

  return ok({
    delegated: true,
    stockAsarPath: target.stockAsarPath,
    resolvedEntryPath: target.resolvedEntryPath,
    exportedResult: execRes.value,
  });
}

export function resolveAndValidateStockTargetSync(
  options: ResolveStockTargetOptions,
): Result<ResolvedStockTarget, AerisarError> {
  const rawFs = options.rawFs ?? getRawFs();
  const candidatePath =
    options.explicitStockAsarPath ??
    (options.resourcesDir !== undefined
      ? path.join(options.resourcesDir, STOCK_BACKUP_FILENAME)
      : undefined);

  if (candidatePath === undefined || candidatePath.length === 0) {
    return err(
      createAerisarError(
        'BOOTSTRAP_FAILED',
        'No stock ASAR delegation target or resourcesDir provided',
      ),
    );
  }

  if (candidatePath.includes('\0')) {
    return err(createAerisarError('PATH_TRAVERSAL_REJECTED', 'Stock ASAR path contains NUL byte'));
  }

  const resolvedCandidate = path.resolve(candidatePath);
  let st: fsSync.Stats;
  try {
    st = rawFs.lstatSync(resolvedCandidate);
  } catch (cause: unknown) {
    return err(
      createAerisarError('BOOTSTRAP_FAILED', 'Stock ASAR delegation target does not exist', {
        cause,
      }),
    );
  }
  if (st.isSymbolicLink()) {
    return err(
      createAerisarError(
        'PATH_TRAVERSAL_REJECTED',
        'Refusing symlinked stock ASAR delegation target',
      ),
    );
  }
  if (!st.isFile()) {
    return err(
      createAerisarError('BOOTSTRAP_FAILED', 'Stock ASAR delegation target is not a regular file'),
    );
  }

  if (options.currentAsarPath !== undefined) {
    try {
      const currentReal = fsSync.realpathSync(path.resolve(options.currentAsarPath));
      const targetReal = fsSync.realpathSync(resolvedCandidate);
      if (currentReal === targetReal) {
        return err(
          createAerisarError(
            'RECURSIVE_DELEGATION_REJECTED',
            'Refusing recursive bootstrap delegation back into current Aerisar archive',
          ),
        );
      }
    } catch {
      // Continue to classification check if realpath fails
    }
  }

  const classification = classifyAsarFileSync(resolvedCandidate, rawFs);
  if (classification.kind === 'aerisar' || classification.kind === 'vencord-wrapper') {
    return err(
      createAerisarError(
        'RECURSIVE_DELEGATION_REJECTED',
        `Refusing recursive delegation into "${classification.kind}" archive`,
      ),
    );
  }

  if (classification.kind !== 'stock') {
    return err(
      createAerisarError(
        'BOOTSTRAP_FAILED',
        `Delegation target is not a verified stock Discord archive (detected: ${classification.kind})`,
      ),
    );
  }

  if (classification.mainEntry === null) {
    return err(
      createAerisarError('INTEGRITY_MISMATCH', 'Stock ASAR package.json missing "main" entry'),
    );
  }

  const safeMain = validateSafeRelativeFilename(classification.mainEntry.replace(/^\.\//, ''));
  if (!safeMain.ok) {
    return safeMain;
  }

  return ok({
    stockAsarPath: resolvedCandidate,
    mainEntry: safeMain.value,
    resolvedEntryPath: path.join(resolvedCandidate, safeMain.value),
    electronVersionHint: classification.electronVersionHint,
    entryCount: classification.entryCount,
  });
}

const FALLBACK_STOCK_CANDIDATES = [
  STOCK_BACKUP_FILENAME,
  'app.asar.backup',
  'app.asar.bak',
  '_app.asar.backup',
  '_app.asar.bak',
] as const;

export function resolveStockTargetWithFallbacksSync(options: {
  readonly resourcesDir: string;
  readonly currentAsarPath?: string;
  readonly rawFs?: RawFsModule;
}): Result<ResolvedStockTarget & { readonly usedFallbackCandidate: boolean }, AerisarError> {
  let primaryError: AerisarError | null = null;

  for (let i = 0; i < FALLBACK_STOCK_CANDIDATES.length; i += 1) {
    const filename = FALLBACK_STOCK_CANDIDATES[i];
    if (filename === undefined) {
      continue;
    }
    const candidatePath = path.join(options.resourcesDir, filename);
    const res = resolveAndValidateStockTargetSync({
      resourcesDir: options.resourcesDir,
      explicitStockAsarPath: candidatePath,
      ...(options.currentAsarPath !== undefined
        ? { currentAsarPath: options.currentAsarPath }
        : {}),
      ...(options.rawFs !== undefined ? { rawFs: options.rawFs } : {}),
    });
    if (res.ok) {
      return ok({
        ...res.value,
        usedFallbackCandidate: i > 0,
      });
    }
    if (i === 0) {
      primaryError = res.error;
    }
  }

  return err(
    primaryError ??
      createAerisarError('BOOTSTRAP_FAILED', 'No verified stock ASAR delegation target found'),
  );
}

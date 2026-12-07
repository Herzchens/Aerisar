import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertNotLiveDiscordPath,
  resolveSafeDirectoryPathSync,
} from '../compatibility/path-guards.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import {
  DEFAULT_CONFIG_V1,
  parseConfigWithFallback,
  validateAndParseConfig,
  type AerisarConfigV1,
} from './schema.ts';
import { ConfigStore, type ConfigPersistenceAdapter } from './store.ts';

export interface FileConfigPersistenceOptions {
  readonly filePath: string;
  readonly forbidLiveDiscord?: boolean;
}

export interface ConfigLoadOutcome {
  readonly config: AerisarConfigV1;
  readonly existed: boolean;
  readonly usedFallback: boolean;
  readonly error?: AerisarError;
}

function getErrCode(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code: unknown }).code)
    : '';
}

function validateSafeConfigTargetSync(
  filePath: string,
  forbidLiveDiscord: boolean,
): Result<string, AerisarError> {
  if (filePath.includes('\0')) {
    return err(createAerisarError('PATH_TRAVERSAL_REJECTED', 'Config file path contains NUL byte'));
  }
  const resolvedFile = path.resolve(filePath);
  const fileName = path.basename(resolvedFile);
  if (forbidLiveDiscord) {
    const liveGuard = assertNotLiveDiscordPath(resolvedFile);
    if (!liveGuard.ok) {
      return liveGuard;
    }
  }

  const safeDirRes = resolveSafeDirectoryPathSync(path.dirname(resolvedFile), {
    forbidLiveDiscord,
    checkExistingFiles: [fileName],
  });
  if (!safeDirRes.ok) {
    return safeDirRes;
  }

  const canonicalFile = path.join(safeDirRes.value, fileName);
  try {
    const targetStat = fs.lstatSync(canonicalFile);
    if (targetStat.isSymbolicLink()) {
      return err(
        createAerisarError('PATH_TRAVERSAL_REJECTED', 'Refusing symlinked configuration file'),
      );
    }
    if (!targetStat.isFile()) {
      return err(
        createAerisarError('IO_FAILED', 'Configuration target exists and is not a regular file'),
      );
    }
  } catch (cause: unknown) {
    if (getErrCode(cause) !== 'ENOENT') {
      return err(createAerisarError('IO_FAILED', 'Failed inspecting config file', { cause }));
    }
  }

  return ok(canonicalFile);
}

export class FileConfigPersistence implements ConfigPersistenceAdapter {
  readonly #filePath: string;
  readonly #forbidLiveDiscord: boolean;

  constructor(options: FileConfigPersistenceOptions) {
    this.#filePath = options.filePath;
    this.#forbidLiveDiscord = options.forbidLiveDiscord ?? true;
  }

  get filePath(): string {
    return path.resolve(this.#filePath);
  }

  loadSync(): Result<ConfigLoadOutcome, AerisarError> {
    const safePathRes = validateSafeConfigTargetSync(this.#filePath, this.#forbidLiveDiscord);
    if (!safePathRes.ok) {
      return safePathRes;
    }

    let rawText: string;
    try {
      rawText = fs.readFileSync(safePathRes.value, 'utf8');
    } catch (cause: unknown) {
      if (getErrCode(cause) === 'ENOENT') {
        return ok({
          config: DEFAULT_CONFIG_V1,
          existed: false,
          usedFallback: false,
        });
      }
      return err(createAerisarError('IO_FAILED', 'Failed reading configuration file', { cause }));
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (cause: unknown) {
      return ok({
        config: DEFAULT_CONFIG_V1,
        existed: true,
        usedFallback: true,
        error: createAerisarError('SCHEMA_VALIDATION_FAILED', 'Configuration JSON is malformed', {
          cause,
        }),
      });
    }

    const fallbackResult = parseConfigWithFallback(parsedJson);
    if (fallbackResult.validationError !== undefined) {
      return ok({
        config: fallbackResult.config,
        existed: true,
        usedFallback: true,
        error: fallbackResult.validationError,
      });
    }

    return ok({
      config: fallbackResult.config,
      existed: true,
      usedFallback: false,
    });
  }

  save(config: AerisarConfigV1): Result<void, AerisarError> {
    const validated = validateAndParseConfig(config);
    if (!validated.ok) {
      return validated;
    }

    const safePathRes = validateSafeConfigTargetSync(this.#filePath, this.#forbidLiveDiscord);
    if (!safePathRes.ok) {
      return safePathRes;
    }

    const targetPath = safePathRes.value;
    const dirPath = path.dirname(targetPath);
    const tmpPath = path.join(dirPath, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);

    try {
      fs.mkdirSync(dirPath, { recursive: true });
      const payload = `${JSON.stringify(validated.value, null, 2)}\n`;
      const fd = fs.openSync(tmpPath, 'w', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, targetPath);
      return ok(undefined);
    } catch (cause: unknown) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp cleanup failure
      }
      return err(
        createAerisarError('IO_FAILED', 'Failed writing atomic configuration file', { cause }),
      );
    }
  }
}

export function loadConfigStoreFromFile(
  options: FileConfigPersistenceOptions & {
    readonly onListenerError?: (cause: unknown) => void;
  },
): Result<
  {
    readonly store: ConfigStore;
    readonly persistence: FileConfigPersistence;
    readonly existed: boolean;
    readonly usedFallback: boolean;
    readonly fallbackError?: AerisarError;
  },
  AerisarError
> {
  const persistence = new FileConfigPersistence(options);
  const loaded = persistence.loadSync();
  if (!loaded.ok) {
    return loaded;
  }

  const init = ConfigStore.fromUnknown(loaded.value.config, persistence, options.onListenerError);
  return ok({
    store: init.store,
    persistence,
    existed: loaded.value.existed,
    usedFallback: loaded.value.usedFallback || init.usedFallback,
    ...(loaded.value.error !== undefined
      ? { fallbackError: loaded.value.error }
      : init.error !== undefined
        ? { fallbackError: init.error }
        : {}),
  });
}

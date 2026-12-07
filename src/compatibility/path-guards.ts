import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, tryCatchAsync, type Result } from '../contracts/result.ts';

export function assertNotLiveDiscordPath(targetPath: string): Result<void, AerisarError> {
  if (targetPath.includes('\0')) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Target path contains invalid NUL byte'),
    );
  }
  const normalized = path.resolve(targetPath).replace(/\\/g, '/').toLowerCase();
  if (
    normalized.includes('/appdata/local/discord') ||
    normalized.includes('/appdata/roaming/discord') ||
    normalized.includes('/discordcanary') ||
    normalized.includes('/discordptb') ||
    normalized.includes('/discorddevelopment') ||
    normalized.includes('/.config/discord') ||
    normalized.includes('/usr/share/discord') ||
    normalized.includes('/opt/discord') ||
    normalized.includes('com.discordapp.discord') ||
    /\/applications\/discord(?:\s+(?:ptb|canary|development))?\.app(?:\/|$)/.test(normalized) ||
    /\/discord(?:canary|ptb|development)?\/app-\d+\.\d+\.\d+(?:\/|$)/.test(normalized) ||
    /\/app-\d+\.\d+\.\d+\/resources(?:\/|$)/.test(normalized)
  ) {
    return err(
      createAerisarError(
        'PATH_TRAVERSAL_REJECTED',
        'Refusing to mutate a live Discord installation directory',
      ),
    );
  }
  return ok(undefined);
}

function getErrCode(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code: unknown }).code)
    : '';
}

function isAllowedSystemRootSymlink(walkPath: string, realTarget: string): boolean {
  if (process.platform !== 'darwin') {
    return false;
  }
  return (
    (walkPath === '/var' && realTarget === '/private/var') ||
    (walkPath === '/tmp' && realTarget === '/private/tmp')
  );
}

export interface ResolveSafeDirectoryOptions {
  readonly forbidLiveDiscord?: boolean;
  readonly checkExistingFiles?: readonly string[];
}

/**
 * Resolves a directory path while rejecting symlinks at the target, along any intermediate
 * path component, and along any checked child files, preventing escapes into live Discord.
 */
export async function resolveSafeDirectoryPath(
  targetPath: string,
  options: ResolveSafeDirectoryOptions = {},
): Promise<Result<string, AerisarError>> {
  if (targetPath.includes('\0')) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Directory path contains invalid NUL byte'),
    );
  }

  const forbidLive = options.forbidLiveDiscord ?? true;
  const resolvedTarget = path.resolve(targetPath);

  if (forbidLive) {
    const directGuard = assertNotLiveDiscordPath(resolvedTarget);
    if (!directGuard.ok) {
      return directGuard;
    }
  }

  const parsed = path.parse(resolvedTarget);
  const relativeFromRoot = resolvedTarget.slice(parsed.root.length);
  const segments = relativeFromRoot.split(path.sep).filter((seg) => seg.length > 0);

  let walkPath = parsed.root;
  let nearestExisting = parsed.root;
  const trailingMissing: string[] = [];
  let hitMissing = false;

  for (const segment of segments) {
    walkPath = path.join(walkPath, segment);
    if (hitMissing) {
      trailingMissing.push(segment);
      continue;
    }
    try {
      const st = await fs.lstat(walkPath);
      if (st.isSymbolicLink()) {
        const realStepRes = await tryCatchAsync(
          () => fs.realpath(walkPath),
          (cause) =>
            createAerisarError('PATH_TRAVERSAL_REJECTED', 'Unresolvable symlink component', {
              cause,
            }),
        );
        if (!realStepRes.ok) {
          return realStepRes;
        }
        if (
          walkPath === resolvedTarget ||
          !isAllowedSystemRootSymlink(walkPath, realStepRes.value)
        ) {
          return err(
            createAerisarError(
              'PATH_TRAVERSAL_REJECTED',
              `Refusing symlink directory component "${segment}"`,
              { metadata: { segment: segment.slice(0, 64) } },
            ),
          );
        }
      }
      nearestExisting = walkPath;
    } catch (cause: unknown) {
      if (getErrCode(cause) !== 'ENOENT') {
        return err(
          createAerisarError('IO_FAILED', 'Failed to inspect directory path component', {
            cause,
          }),
        );
      }
      hitMissing = true;
      trailingMissing.push(segment);
    }
  }

  const realAncestorRes = await tryCatchAsync(
    () => fs.realpath(nearestExisting),
    (cause) => createAerisarError('IO_FAILED', 'Failed to resolve directory realpath', { cause }),
  );
  if (!realAncestorRes.ok) {
    return realAncestorRes;
  }

  const canonicalTarget =
    trailingMissing.length > 0
      ? path.join(realAncestorRes.value, ...trailingMissing)
      : realAncestorRes.value;

  if (forbidLive) {
    const canonicalGuard = assertNotLiveDiscordPath(canonicalTarget);
    if (!canonicalGuard.ok) {
      return canonicalGuard;
    }
  }

  if (options.checkExistingFiles !== undefined) {
    for (const file of options.checkExistingFiles) {
      const artifactPath = path.join(canonicalTarget, file);
      try {
        const st = await fs.lstat(artifactPath);
        if (st.isSymbolicLink()) {
          return err(
            createAerisarError('PATH_TRAVERSAL_REJECTED', `Refusing symlinked artifact "${file}"`, {
              metadata: { file },
            }),
          );
        }
      } catch (cause: unknown) {
        if (getErrCode(cause) !== 'ENOENT') {
          return err(
            createAerisarError('IO_FAILED', `Failed to inspect artifact "${file}"`, { cause }),
          );
        }
      }
    }
  }

  return ok(canonicalTarget);
}

export function resolveSafeDirectoryPathSync(
  targetPath: string,
  options: ResolveSafeDirectoryOptions = {},
): Result<string, AerisarError> {
  if (targetPath.includes('\0')) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Directory path contains invalid NUL byte'),
    );
  }

  const forbidLive = options.forbidLiveDiscord ?? true;
  const resolvedTarget = path.resolve(targetPath);

  if (forbidLive) {
    const directGuard = assertNotLiveDiscordPath(resolvedTarget);
    if (!directGuard.ok) {
      return directGuard;
    }
  }

  const parsed = path.parse(resolvedTarget);
  const relativeFromRoot = resolvedTarget.slice(parsed.root.length);
  const segments = relativeFromRoot.split(path.sep).filter((seg) => seg.length > 0);

  let walkPath = parsed.root;
  let nearestExisting = parsed.root;
  const trailingMissing: string[] = [];
  let hitMissing = false;

  for (const segment of segments) {
    walkPath = path.join(walkPath, segment);
    if (hitMissing) {
      trailingMissing.push(segment);
      continue;
    }
    try {
      const st = fsSync.lstatSync(walkPath);
      if (st.isSymbolicLink()) {
        let realStep: string;
        try {
          realStep = fsSync.realpathSync(walkPath);
        } catch (cause: unknown) {
          return err(
            createAerisarError('PATH_TRAVERSAL_REJECTED', 'Unresolvable symlink component', {
              cause,
            }),
          );
        }
        if (walkPath === resolvedTarget || !isAllowedSystemRootSymlink(walkPath, realStep)) {
          return err(
            createAerisarError(
              'PATH_TRAVERSAL_REJECTED',
              `Refusing symlink directory component "${segment}"`,
              { metadata: { segment: segment.slice(0, 64) } },
            ),
          );
        }
      }
      nearestExisting = walkPath;
    } catch (cause: unknown) {
      if (getErrCode(cause) !== 'ENOENT') {
        return err(
          createAerisarError('IO_FAILED', 'Failed to inspect directory path component', {
            cause,
          }),
        );
      }
      hitMissing = true;
      trailingMissing.push(segment);
    }
  }

  let realAncestor: string;
  try {
    realAncestor = fsSync.realpathSync(nearestExisting);
  } catch (cause: unknown) {
    return err(createAerisarError('IO_FAILED', 'Failed to resolve directory realpath', { cause }));
  }

  const canonicalTarget =
    trailingMissing.length > 0 ? path.join(realAncestor, ...trailingMissing) : realAncestor;

  if (forbidLive) {
    const canonicalGuard = assertNotLiveDiscordPath(canonicalTarget);
    if (!canonicalGuard.ok) {
      return canonicalGuard;
    }
  }

  if (options.checkExistingFiles !== undefined) {
    for (const file of options.checkExistingFiles) {
      const artifactPath = path.join(canonicalTarget, file);
      try {
        const st = fsSync.lstatSync(artifactPath);
        if (st.isSymbolicLink()) {
          return err(
            createAerisarError('PATH_TRAVERSAL_REJECTED', `Refusing symlinked artifact "${file}"`, {
              metadata: { file },
            }),
          );
        }
      } catch (cause: unknown) {
        if (getErrCode(cause) !== 'ENOENT') {
          return err(
            createAerisarError('IO_FAILED', `Failed to inspect artifact "${file}"`, { cause }),
          );
        }
      }
    }
  }

  return ok(canonicalTarget);
}

/**
 * Ensures `candidatePath` stays strictly inside `rootDir` after canonicalization and is not a symlink.
 */
export async function assertNoSymlinkFileInside(
  rootDir: string,
  relativePath: string,
): Promise<Result<string, AerisarError>> {
  if (
    relativePath.length === 0 ||
    relativePath.includes('\0') ||
    path.isAbsolute(relativePath) ||
    relativePath.includes('..')
  ) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Invalid relative path inside directory'),
    );
  }
  const normalizedRoot = path.resolve(rootDir);
  const candidate = path.resolve(normalizedRoot, relativePath);
  const rel = path.relative(normalizedRoot, candidate);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Resolved file path escapes root directory'),
    );
  }

  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  let cursor = normalizedRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    try {
      const st = await fs.lstat(cursor);
      if (st.isSymbolicLink()) {
        return err(
          createAerisarError(
            'PATH_TRAVERSAL_REJECTED',
            `Refusing symlink component "${segment}" inside protected directory`,
          ),
        );
      }
    } catch (cause: unknown) {
      if (getErrCode(cause) !== 'ENOENT') {
        return err(createAerisarError('IO_FAILED', 'Failed to inspect path component', { cause }));
      }
      break;
    }
  }

  return ok(candidate);
}

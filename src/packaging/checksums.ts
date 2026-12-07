import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, tryCatchAsync, type Result } from '../contracts/result.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export interface Sha256Entry {
  readonly sha256: string;
  readonly filename: string;
}

export function computeSha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function validateSafeRelativeFilename(filename: string): Result<string, AerisarError> {
  if (filename.length === 0 || filename.length > 256) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Artifact filename length is invalid'),
    );
  }
  if (filename.includes('\0') || filename.includes('\\') || filename.startsWith('/')) {
    return err(
      createAerisarError(
        'PATH_TRAVERSAL_REJECTED',
        'Artifact filename contains disallowed path characters',
        { metadata: { filename: filename.slice(0, 64) } },
      ),
    );
  }
  if (/^[A-Za-z]:/.test(filename)) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Drive-qualified artifact paths are forbidden'),
    );
  }

  const segments = filename.split('/');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      !SAFE_SEGMENT_RE.test(segment)
    ) {
      return err(
        createAerisarError(
          'PATH_TRAVERSAL_REJECTED',
          'Artifact filename contains unsafe path segment',
          { metadata: { segment: segment.slice(0, 64) } },
        ),
      );
    }
  }

  return ok(filename);
}

export function formatSha256Sums(entries: readonly Sha256Entry[]): Result<string, AerisarError> {
  const seen = new Set<string>();
  const sorted = entries.toSorted((a, b) =>
    a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0,
  );

  const lines: string[] = [];
  for (const entry of sorted) {
    const safeName = validateSafeRelativeFilename(entry.filename);
    if (!safeName.ok) {
      return safeName;
    }
    const digest = entry.sha256.toLowerCase();
    if (!SHA256_HEX_RE.test(digest)) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'Invalid SHA-256 hex digest', {
          metadata: { filename: safeName.value },
        }),
      );
    }
    if (seen.has(safeName.value)) {
      return err(
        createAerisarError(
          'INTEGRITY_MISMATCH',
          `Duplicate checksum entry for "${safeName.value}"`,
        ),
      );
    }
    seen.add(safeName.value);
    lines.push(`${digest}  ${safeName.value}`);
  }

  return ok(`${lines.join('\n')}\n`);
}

export function parseSha256Sums(content: string): Result<readonly Sha256Entry[], AerisarError> {
  const rawLines = content.split(/\r?\n/);
  const entries: Sha256Entry[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line === undefined || line.trim().length === 0) {
      continue;
    }
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
    if (match === null) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', `Malformed SHA256SUMS line at line ${i + 1}`),
      );
    }
    const digest = match[1];
    const rawName = match[2];
    if (digest === undefined || rawName === undefined) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', `Malformed SHA256SUMS line at line ${i + 1}`),
      );
    }
    const safeName = validateSafeRelativeFilename(rawName);
    if (!safeName.ok) {
      return safeName;
    }
    if (seen.has(safeName.value)) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', `Duplicate SHA256SUMS entry "${safeName.value}"`),
      );
    }
    seen.add(safeName.value);
    entries.push({ sha256: digest.toLowerCase(), filename: safeName.value });
  }

  if (entries.length === 0) {
    return err(createAerisarError('INTEGRITY_MISMATCH', 'SHA256SUMS content contains no entries'));
  }

  return ok(entries);
}

function timingSafeHexEquals(expectedHex: string, actualHex: string): boolean {
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  const actualBuf = Buffer.from(actualHex.toLowerCase(), 'utf8');
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
}

export async function verifySha256SumsInDirectory(
  baseDir: string,
  sumsContent: string,
): Promise<Result<readonly Sha256Entry[], AerisarError>> {
  const parsed = parseSha256Sums(sumsContent);
  if (!parsed.ok) {
    return parsed;
  }

  const resolvedBase = path.resolve(baseDir);
  const realBaseRes = await tryCatchAsync(
    () => fs.realpath(resolvedBase),
    (cause) =>
      createAerisarError('INTEGRITY_MISMATCH', 'Failed to resolve checksum base directory', {
        cause,
      }),
  );
  if (!realBaseRes.ok) {
    return realBaseRes;
  }
  const realBase = realBaseRes.value;

  for (const entry of parsed.value) {
    const segments = entry.filename.split('/');
    let currentPath = resolvedBase;
    for (let idx = 0; idx < segments.length; idx += 1) {
      const seg = segments[idx];
      if (seg === undefined) {
        continue;
      }
      currentPath = path.join(currentPath, seg);
      const isLeaf = idx === segments.length - 1;
      const statRes = await tryCatchAsync(
        () => fs.lstat(currentPath),
        (cause) =>
          createAerisarError(
            'INTEGRITY_MISMATCH',
            `Failed to stat artifact "${entry.filename}" for checksum verification`,
            { cause, metadata: { filename: entry.filename } },
          ),
      );
      if (!statRes.ok) {
        return statRes;
      }
      if (statRes.value.isSymbolicLink()) {
        return err(
          createAerisarError(
            'PATH_TRAVERSAL_REJECTED',
            `Symlink component in "${entry.filename}" is forbidden during checksum verification`,
            { metadata: { filename: entry.filename } },
          ),
        );
      }
      if (!isLeaf && !statRes.value.isDirectory()) {
        return err(
          createAerisarError(
            'INTEGRITY_MISMATCH',
            `Checksum ancestor in "${entry.filename}" is not a directory`,
            { metadata: { filename: entry.filename } },
          ),
        );
      }
      if (isLeaf && !statRes.value.isFile()) {
        return err(
          createAerisarError(
            'INTEGRITY_MISMATCH',
            `Checksum target "${entry.filename}" is not a regular file`,
            { metadata: { filename: entry.filename } },
          ),
        );
      }
    }

    const candidatePath = path.resolve(resolvedBase, entry.filename);
    const relative = path.relative(resolvedBase, candidatePath);
    if (relative.startsWith('..') || path.isAbsolute(relative) || relative.length === 0) {
      return err(
        createAerisarError('PATH_TRAVERSAL_REJECTED', 'Resolved checksum target escapes baseDir'),
      );
    }

    const realCandidateRes = await tryCatchAsync(
      () => fs.realpath(candidatePath),
      (cause) =>
        createAerisarError(
          'INTEGRITY_MISMATCH',
          `Failed to resolve artifact "${entry.filename}" for checksum verification`,
          { cause, metadata: { filename: entry.filename } },
        ),
    );
    if (!realCandidateRes.ok) {
      return realCandidateRes;
    }
    const realRel = path.relative(realBase, realCandidateRes.value);
    if (realRel.startsWith('..') || path.isAbsolute(realRel) || realRel.length === 0) {
      return err(
        createAerisarError(
          'PATH_TRAVERSAL_REJECTED',
          'Canonical checksum target escapes base directory',
        ),
      );
    }

    const fileRead = await tryCatchAsync(
      () => fs.readFile(realCandidateRes.value),
      (cause) =>
        createAerisarError(
          'INTEGRITY_MISMATCH',
          `Failed to read artifact "${entry.filename}" for checksum verification`,
          { cause, metadata: { filename: entry.filename } },
        ),
    );
    if (!fileRead.ok) {
      return fileRead;
    }

    const actualHex = computeSha256Hex(fileRead.value);
    if (!timingSafeHexEquals(entry.sha256, actualHex)) {
      return err(
        createAerisarError(
          'INTEGRITY_MISMATCH',
          `SHA-256 mismatch for artifact "${entry.filename}"`,
          {
            metadata: {
              filename: entry.filename,
              expectedSha256: entry.sha256,
              actualSha256: actualHex,
            },
          },
        ),
      );
    }
  }

  return ok(parsed.value);
}

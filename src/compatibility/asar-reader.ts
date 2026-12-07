import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { FORBIDDEN_OBJECT_KEYS, isPlainObject } from '../contracts/ipc.ts';
import { err, ok, tryCatchAsync, type Result } from '../contracts/result.ts';

const MAX_ASAR_HEADER_BYTES = 16 * 1024 * 1024;
const MAX_ASAR_ENTRIES = 65_536;
const MAX_ASAR_TREE_DEPTH = 64;
const DEFAULT_MAX_EXTRACT_BYTES = 8 * 1024 * 1024;

export interface RawFsModule {
  readonly promises: {
    readonly open: (path: string, flags: string) => Promise<fs.promises.FileHandle>;
    readonly lstat: (path: string) => Promise<fs.Stats>;
  };
  readonly lstatSync: typeof fs.lstatSync;
  readonly openSync: typeof fs.openSync;
  readonly readSync: typeof fs.readSync;
  readonly closeSync: typeof fs.closeSync;
  readonly readdirSync: typeof fs.readdirSync;
  readonly existsSync: typeof fs.existsSync;
  readonly copyFileSync: typeof fs.copyFileSync;
  readonly renameSync: typeof fs.renameSync;
  readonly rmSync: typeof fs.rmSync;
}

let cachedRawFs: RawFsModule | null = null;

/**
 * Returns `original-fs` inside Electron main/preload so `.asar` files are read as raw archive
 * bytes instead of triggering Electron's virtual filesystem interceptor; falls back to `node:fs`.
 */
export function getRawFs(): RawFsModule {
  if (cachedRawFs !== null) {
    return cachedRawFs;
  }
  if (typeof process !== 'undefined' && typeof process.versions['electron'] === 'string') {
    try {
      const req = createRequire(
        typeof __filename === 'string' ? __filename : path.join(process.cwd(), 'package.json'),
      );
      const originalFs: unknown = req('original-fs');
      if (
        typeof originalFs === 'object' &&
        originalFs !== null &&
        'promises' in originalFs &&
        'openSync' in originalFs &&
        'readSync' in originalFs &&
        typeof (originalFs as { promises: unknown }).promises === 'object'
      ) {
        cachedRawFs = originalFs as RawFsModule;
        return cachedRawFs;
      }
    } catch {
      // Fall back to standard node:fs if original-fs is unavailable
    }
  }
  cachedRawFs = fs;
  return cachedRawFs;
}

export interface AsarFileEntryMeta {
  readonly path: string;
  readonly size: number;
  readonly offset: number;
  readonly unpacked: boolean;
  readonly sha256?: string;
}

export interface AsarArchiveIndex {
  readonly archiveSizeBytes: number;
  readonly dataOffset: number;
  readonly entries: readonly AsarFileEntryMeta[];
  readonly byPath: ReadonlyMap<string, AsarFileEntryMeta>;
}

interface RawAsarDirectory {
  readonly files: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}

function hasUnsafeSegment(name: string): boolean {
  return (
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    FORBIDDEN_OBJECT_KEYS.has(name)
  );
}

function parseHeaderTree(
  rootObj: Record<string, unknown>,
  archiveSizeBytes: number,
  dataOffset: number,
): Result<AsarFileEntryMeta[], AerisarError> {
  const rootFiles = rootObj['files'];
  if (!isRecord(rootFiles)) {
    return err(
      createAerisarError('INTEGRITY_MISMATCH', 'ASAR header JSON missing root "files" map'),
    );
  }

  const entries: AsarFileEntryMeta[] = [];
  const stack: Array<{
    readonly dir: RawAsarDirectory;
    readonly prefix: string;
    readonly depth: number;
  }> = [{ dir: { files: rootFiles }, prefix: '', depth: 0 }];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      continue;
    }
    if (current.depth > MAX_ASAR_TREE_DEPTH) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'ASAR directory hierarchy exceeds safe depth'),
      );
    }

    for (const name of Object.getOwnPropertyNames(current.dir.files)) {
      if (hasUnsafeSegment(name)) {
        return err(
          createAerisarError(
            'PATH_TRAVERSAL_REJECTED',
            `Unsafe ASAR entry name "${name.slice(0, 64)}"`,
          ),
        );
      }

      if (entries.length >= MAX_ASAR_ENTRIES) {
        return err(
          createAerisarError('INTEGRITY_MISMATCH', 'ASAR archive entry count exceeds safety cap'),
        );
      }

      const node = current.dir.files[name];
      if (!isRecord(node)) {
        return err(
          createAerisarError('INTEGRITY_MISMATCH', `Invalid ASAR header node for "${name}"`),
        );
      }

      const entryPath = current.prefix.length > 0 ? `${current.prefix}/${name}` : name;
      const nestedFiles = node['files'];
      if (nestedFiles !== undefined) {
        if (!isRecord(nestedFiles)) {
          return err(
            createAerisarError(
              'INTEGRITY_MISMATCH',
              `Invalid ASAR directory children for "${entryPath}"`,
            ),
          );
        }
        stack.push({ dir: { files: nestedFiles }, prefix: entryPath, depth: current.depth + 1 });
        continue;
      }

      const linkTarget = node['link'];
      if (linkTarget !== undefined) {
        return err(
          createAerisarError(
            'PATH_TRAVERSAL_REJECTED',
            `Symlink entry "${entryPath}" is forbidden in verified ASAR archives`,
          ),
        );
      }

      const unpacked = node['unpacked'] === true;
      const rawSize = node['size'];
      if (typeof rawSize !== 'number' || !Number.isInteger(rawSize) || rawSize < 0) {
        return err(
          createAerisarError('INTEGRITY_MISMATCH', `Invalid ASAR file size for "${entryPath}"`),
        );
      }

      let offset = 0;
      if (!unpacked) {
        const rawOffset = node['offset'];
        if (typeof rawOffset !== 'string' || !/^(?:0|[1-9]\d*)$/.test(rawOffset)) {
          return err(
            createAerisarError('INTEGRITY_MISMATCH', `Invalid ASAR file offset for "${entryPath}"`),
          );
        }
        offset = Number(rawOffset);
        if (!Number.isSafeInteger(offset) || dataOffset + offset + rawSize > archiveSizeBytes) {
          return err(
            createAerisarError(
              'INTEGRITY_MISMATCH',
              `ASAR entry "${entryPath}" bounds exceed archive byte length`,
            ),
          );
        }
      }

      let sha256: string | undefined;
      const integrity = node['integrity'];
      if (isRecord(integrity)) {
        if (integrity['algorithm'] === 'SHA256' && typeof integrity['hash'] === 'string') {
          sha256 = integrity['hash'].toLowerCase();
        }
      }

      const entry: AsarFileEntryMeta =
        sha256 !== undefined
          ? { path: entryPath, size: rawSize, offset, unpacked, sha256 }
          : { path: entryPath, size: rawSize, offset, unpacked };
      entries.push(entry);
    }
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return ok(entries);
}

export async function readAsarIndex(
  asarPath: string,
  rawFs: RawFsModule = getRawFs(),
): Promise<Result<AsarArchiveIndex, AerisarError>> {
  const statRes = await tryCatchAsync(
    () => rawFs.promises.lstat(asarPath),
    (cause) =>
      createAerisarError('IO_FAILED', 'Failed to inspect ASAR archive file', {
        cause,
        metadata: { asarName: path.basename(asarPath) },
      }),
  );
  if (!statRes.ok) {
    return statRes;
  }
  if (statRes.value.isSymbolicLink()) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Refusing symlinked ASAR archive file'),
    );
  }
  if (!statRes.value.isFile()) {
    return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR target is not a regular file'));
  }

  const archiveSizeBytes = statRes.value.size;
  if (archiveSizeBytes < 16) {
    return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR archive is truncated (< 16 bytes)'));
  }

  const openRes = await tryCatchAsync(
    () => rawFs.promises.open(asarPath, 'r'),
    (cause) =>
      createAerisarError('IO_FAILED', 'Failed to open ASAR archive for reading', { cause }),
  );
  if (!openRes.ok) {
    return openRes;
  }

  const handle = openRes.value;
  try {
    const prefix = Buffer.alloc(16);
    const prefixRead = await handle.read(prefix, 0, 16, 0);
    if (prefixRead.bytesRead < 16) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR pickle header is truncated'));
    }

    const sizePicklePayloadSize = prefix.readUInt32LE(0);
    const headerSize = prefix.readUInt32LE(4);
    const headerPicklePayloadSize = prefix.readUInt32LE(8);
    const jsonByteLength = prefix.readUInt32LE(12);

    if (sizePicklePayloadSize !== 4) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'Invalid ASAR size pickle header marker'),
      );
    }
    if (headerSize < 12 || headerSize > MAX_ASAR_HEADER_BYTES) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'ASAR header size is out of safe bounds', {
          metadata: { headerSize },
        }),
      );
    }
    const dataOffset = 8 + headerSize;
    if (dataOffset > archiveSizeBytes) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR header extends past end of file'));
    }
    if (headerPicklePayloadSize > headerSize - 4 || jsonByteLength > headerPicklePayloadSize - 4) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'ASAR pickle string length exceeds header bounds'),
      );
    }

    const jsonBuf = Buffer.alloc(jsonByteLength);
    const jsonRead = await handle.read(jsonBuf, 0, jsonByteLength, 16);
    if (jsonRead.bytesRead !== jsonByteLength) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'Truncated ASAR header JSON payload'));
    }

    let parsedHeader: unknown;
    try {
      parsedHeader = JSON.parse(jsonBuf.toString('utf8'));
    } catch (cause: unknown) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'Corrupt ASAR header JSON', { cause }));
    }

    if (!isRecord(parsedHeader)) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR header root must be an object'));
    }

    const treeRes = parseHeaderTree(parsedHeader, archiveSizeBytes, dataOffset);
    if (!treeRes.ok) {
      return treeRes;
    }

    const byPath = new Map<string, AsarFileEntryMeta>(
      treeRes.value.map((entry) => [entry.path, entry]),
    );
    return ok({
      archiveSizeBytes,
      dataOffset,
      entries: treeRes.value,
      byPath,
    });
  } catch (cause: unknown) {
    return err(
      createAerisarError('IO_FAILED', 'Failed while parsing ASAR archive header', { cause }),
    );
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function extractAsarEntryBytes(
  asarPath: string,
  entryPath: string,
  options: {
    readonly maxBytes?: number;
    readonly verifyEntryIntegrity?: boolean;
    readonly rawFs?: RawFsModule;
  } = {},
): Promise<Result<Buffer, AerisarError>> {
  const normalizedEntry = entryPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const rawFs = options.rawFs ?? getRawFs();
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_EXTRACT_BYTES;

  const indexRes = await readAsarIndex(asarPath, rawFs);
  if (!indexRes.ok) {
    return indexRes;
  }

  const meta = indexRes.value.byPath.get(normalizedEntry);
  if (meta === undefined) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        `Entry "${normalizedEntry}" not found in ASAR archive`,
      ),
    );
  }
  if (meta.unpacked) {
    return err(
      createAerisarError(
        'PACKAGING_FAILED',
        `Entry "${normalizedEntry}" is unpacked and cannot be read inline`,
      ),
    );
  }
  if (meta.size > maxBytes) {
    return err(
      createAerisarError(
        'PACKAGING_FAILED',
        `ASAR entry "${normalizedEntry}" exceeds extraction size ceiling`,
        { metadata: { size: meta.size, maxBytes } },
      ),
    );
  }

  const openRes = await tryCatchAsync(
    () => rawFs.promises.open(asarPath, 'r'),
    (cause) =>
      createAerisarError('IO_FAILED', 'Failed to open ASAR archive for entry read', { cause }),
  );
  if (!openRes.ok) {
    return openRes;
  }

  const handle = openRes.value;
  try {
    const buf = Buffer.alloc(meta.size);
    let totalRead = 0;
    while (totalRead < meta.size) {
      const chunk = await handle.read(
        buf,
        totalRead,
        meta.size - totalRead,
        indexRes.value.dataOffset + meta.offset + totalRead,
      );
      if (chunk.bytesRead === 0) {
        return err(
          createAerisarError(
            'INTEGRITY_MISMATCH',
            `Unexpected EOF reading ASAR entry "${normalizedEntry}"`,
          ),
        );
      }
      totalRead += chunk.bytesRead;
    }

    if (options.verifyEntryIntegrity === true && meta.sha256 !== undefined) {
      const actualHash = createHash('sha256').update(buf).digest('hex');
      if (actualHash !== meta.sha256) {
        return err(
          createAerisarError(
            'INTEGRITY_MISMATCH',
            `Embedded ASAR integrity mismatch for "${normalizedEntry}"`,
          ),
        );
      }
    }

    return ok(buf);
  } catch (cause: unknown) {
    return err(
      createAerisarError('IO_FAILED', `Failed reading ASAR entry "${normalizedEntry}"`, { cause }),
    );
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function readAsarIndexSync(
  asarPath: string,
  rawFs: RawFsModule = getRawFs(),
): Result<AsarArchiveIndex, AerisarError> {
  let st: fs.Stats;
  try {
    st = rawFs.lstatSync(asarPath);
  } catch (cause: unknown) {
    return err(
      createAerisarError('IO_FAILED', 'Failed to inspect ASAR archive file', {
        cause,
        metadata: { asarName: path.basename(asarPath) },
      }),
    );
  }
  if (st.isSymbolicLink()) {
    return err(
      createAerisarError('PATH_TRAVERSAL_REJECTED', 'Refusing symlinked ASAR archive file'),
    );
  }
  if (!st.isFile()) {
    return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR target is not a regular file'));
  }

  const archiveSizeBytes = st.size;
  if (archiveSizeBytes < 16) {
    return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR archive is truncated (< 16 bytes)'));
  }

  let fd: number;
  try {
    fd = rawFs.openSync(asarPath, 'r');
  } catch (cause: unknown) {
    return err(
      createAerisarError('IO_FAILED', 'Failed to open ASAR archive for reading', { cause }),
    );
  }

  try {
    const prefix = Buffer.alloc(16);
    if (rawFs.readSync(fd, prefix, 0, 16, 0) < 16) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR pickle header is truncated'));
    }

    const sizePicklePayloadSize = prefix.readUInt32LE(0);
    const headerSize = prefix.readUInt32LE(4);
    const headerPicklePayloadSize = prefix.readUInt32LE(8);
    const jsonByteLength = prefix.readUInt32LE(12);

    if (sizePicklePayloadSize !== 4) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'Invalid ASAR size pickle header marker'),
      );
    }
    if (headerSize < 12 || headerSize > MAX_ASAR_HEADER_BYTES) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'ASAR header size is out of safe bounds', {
          metadata: { headerSize },
        }),
      );
    }
    const dataOffset = 8 + headerSize;
    if (dataOffset > archiveSizeBytes) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR header extends past end of file'));
    }
    if (headerPicklePayloadSize > headerSize - 4 || jsonByteLength > headerPicklePayloadSize - 4) {
      return err(
        createAerisarError('INTEGRITY_MISMATCH', 'ASAR pickle string length exceeds header bounds'),
      );
    }

    const jsonBuf = Buffer.alloc(jsonByteLength);
    if (rawFs.readSync(fd, jsonBuf, 0, jsonByteLength, 16) !== jsonByteLength) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'Truncated ASAR header JSON payload'));
    }

    let parsedHeader: unknown;
    try {
      parsedHeader = JSON.parse(jsonBuf.toString('utf8'));
    } catch (cause: unknown) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'Corrupt ASAR header JSON', { cause }));
    }

    if (!isRecord(parsedHeader)) {
      return err(createAerisarError('INTEGRITY_MISMATCH', 'ASAR header root must be an object'));
    }

    const treeRes = parseHeaderTree(parsedHeader, archiveSizeBytes, dataOffset);
    if (!treeRes.ok) {
      return treeRes;
    }

    const byPath = new Map<string, AsarFileEntryMeta>(
      treeRes.value.map((entry) => [entry.path, entry]),
    );
    return ok({
      archiveSizeBytes,
      dataOffset,
      entries: treeRes.value,
      byPath,
    });
  } catch (cause: unknown) {
    return err(
      createAerisarError('IO_FAILED', 'Failed while parsing ASAR archive header', { cause }),
    );
  } finally {
    try {
      rawFs.closeSync(fd);
    } catch {
      // Ignore close error
    }
  }
}

export function extractAsarEntryBytesSync(
  asarPath: string,
  entryPath: string,
  options: {
    readonly maxBytes?: number;
    readonly verifyEntryIntegrity?: boolean;
    readonly rawFs?: RawFsModule;
  } = {},
): Result<Buffer, AerisarError> {
  const normalizedEntry = entryPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const rawFs = options.rawFs ?? getRawFs();
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_EXTRACT_BYTES;

  const indexRes = readAsarIndexSync(asarPath, rawFs);
  if (!indexRes.ok) {
    return indexRes;
  }

  const meta = indexRes.value.byPath.get(normalizedEntry);
  if (meta === undefined) {
    return err(
      createAerisarError(
        'INTEGRITY_MISMATCH',
        `Entry "${normalizedEntry}" not found in ASAR archive`,
      ),
    );
  }
  if (meta.unpacked) {
    return err(
      createAerisarError(
        'PACKAGING_FAILED',
        `Entry "${normalizedEntry}" is unpacked and cannot be read inline`,
      ),
    );
  }
  if (meta.size > maxBytes) {
    return err(
      createAerisarError(
        'PACKAGING_FAILED',
        `ASAR entry "${normalizedEntry}" exceeds extraction size ceiling`,
        { metadata: { size: meta.size, maxBytes } },
      ),
    );
  }

  let fd: number;
  try {
    fd = rawFs.openSync(asarPath, 'r');
  } catch (cause: unknown) {
    return err(
      createAerisarError('IO_FAILED', 'Failed to open ASAR archive for entry read', { cause }),
    );
  }

  try {
    const buf = Buffer.alloc(meta.size);
    let totalRead = 0;
    while (totalRead < meta.size) {
      const bytesRead = rawFs.readSync(
        fd,
        buf,
        totalRead,
        meta.size - totalRead,
        indexRes.value.dataOffset + meta.offset + totalRead,
      );
      if (bytesRead === 0) {
        return err(
          createAerisarError(
            'INTEGRITY_MISMATCH',
            `Unexpected EOF reading ASAR entry "${normalizedEntry}"`,
          ),
        );
      }
      totalRead += bytesRead;
    }

    if (options.verifyEntryIntegrity === true && meta.sha256 !== undefined) {
      const actualHash = createHash('sha256').update(buf).digest('hex');
      if (actualHash !== meta.sha256) {
        return err(
          createAerisarError(
            'INTEGRITY_MISMATCH',
            `Embedded ASAR integrity mismatch for "${normalizedEntry}"`,
          ),
        );
      }
    }

    return ok(buf);
  } catch (cause: unknown) {
    return err(
      createAerisarError('IO_FAILED', `Failed reading ASAR entry "${normalizedEntry}"`, { cause }),
    );
  } finally {
    try {
      rawFs.closeSync(fd);
    } catch {
      // Ignore close error
    }
  }
}

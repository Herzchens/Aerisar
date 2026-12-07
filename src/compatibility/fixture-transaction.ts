import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import { decideRecovery, type TransactionJournal, type TransactionStage } from './recovery.ts';

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function checkedDigest(path: string): string | null {
  if (!existsSync(path)) {
    return null;
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
    throw new Error('Unsafe fixture file');
  }
  return digest(readFileSync(path));
}

function durableWrite(path: string, bytes: Uint8Array): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Owns a newly created disposable directory. No arbitrary installation path is accepted.
export class DisposableArchiveTransaction {
  readonly #root: string;
  #journal: TransactionJournal | null = null;
  #busy = false;
  #disposed = false;

  private constructor(root: string) {
    this.#root = root;
  }

  static create(original: Uint8Array): DisposableArchiveTransaction {
    const root = mkdtempSync(join(tmpdir(), 'aerisar-fixture-'));
    try {
      durableWrite(join(root, 'target.asar'), original);
      return new DisposableArchiveTransaction(root);
    } catch (cause: unknown) {
      rmSync(root, { recursive: true, force: true });
      throw cause;
    }
  }

  #path(name: 'target.asar' | 'previous.asar' | 'stock.asar' | 'next.asar' | 'journal.json' | 'journal.next'): string {
    return join(this.#root, name);
  }

  #saveJournal(journal: TransactionJournal): void {
    durableWrite(this.#path('journal.next'), Buffer.from(JSON.stringify(journal)));
    renameSync(this.#path('journal.next'), this.#path('journal.json'));
    this.#journal = journal;
  }

  replace(
    replacement: Uint8Array,
    expectedOriginalDigest: string,
    expectedReplacementDigest: string,
    afterStage?: (stage: TransactionStage) => void,
  ): Result<void, AerisarError> {
    if (this.#disposed || this.#busy || this.#journal !== null) {
      return err(createAerisarError('IO_FAILED', 'Fixture transaction is not available'));
    }
    this.#busy = true;
    try {
      const target = this.#path('target.asar');
      const original = readFileSync(target);
      if (
        checkedDigest(target) !== expectedOriginalDigest ||
        digest(original) !== expectedOriginalDigest ||
        digest(replacement) !== expectedReplacementDigest ||
        expectedOriginalDigest === expectedReplacementDigest
      ) {
        return err(createAerisarError('INTEGRITY_MISMATCH', 'Fixture archive digest mismatch'));
      }
      const checkpoint = (stage: TransactionStage): void => {
        this.#saveJournal({
          stage,
          previousDigest: expectedOriginalDigest,
          replacementDigest: expectedReplacementDigest,
          stockDigest: expectedOriginalDigest,
        });
        afterStage?.(stage);
      };
      checkpoint('prepared');
      durableWrite(this.#path('previous.asar'), original);
      durableWrite(this.#path('stock.asar'), original);
      durableWrite(this.#path('next.asar'), replacement);
      if (
        checkedDigest(this.#path('previous.asar')) !== expectedOriginalDigest ||
        checkedDigest(this.#path('stock.asar')) !== expectedOriginalDigest ||
        checkedDigest(this.#path('next.asar')) !== expectedReplacementDigest
      ) {
        throw new Error('Fixture staging integrity mismatch');
      }
      checkpoint('backup-verified');
      renameSync(this.#path('next.asar'), target);
      checkpoint('replacement-published');
      if (checkedDigest(target) !== expectedReplacementDigest) {
        throw new Error('Published fixture integrity mismatch');
      }
      checkpoint('replacement-verified');
      checkpoint('committed');
      return ok(undefined);
    } catch (cause: unknown) {
      return err(createAerisarError('IO_FAILED', 'Fixture replacement interrupted; recovery required', { cause }));
    } finally {
      this.#busy = false;
    }
  }

  recover(): Result<'keep' | 'restored', AerisarError> {
    if (this.#disposed || this.#busy) {
      return err(createAerisarError('IO_FAILED', 'Fixture recovery unavailable'));
    }
    this.#busy = true;
    try {
      if (this.#journal === null) {
        return ok('keep');
      }
      const target = this.#path('target.asar');
      const decision = decideRecovery(
        this.#journal,
        checkedDigest(target),
        checkedDigest(this.#path('previous.asar')),
        checkedDigest(this.#path('stock.asar')),
      );
      if (decision === 'manual-repair') {
        return err(createAerisarError('INTEGRITY_MISMATCH', 'Fixture requires manual repair', { recoverable: false }));
      }
      if (decision === 'restore-previous') {
        const previous = readFileSync(this.#path('previous.asar'));
        if (digest(previous) !== this.#journal.previousDigest) {
          return err(createAerisarError('INTEGRITY_MISMATCH', 'Previous fixture changed'));
        }
        // Do not consume the only backup when restoring.
        const restore = join(this.#root, 'restore.asar');
        durableWrite(restore, previous);
        renameSync(restore, target);
        if (checkedDigest(target) !== this.#journal.previousDigest) {
          throw new Error('Fixture rollback integrity mismatch');
        }
        return ok('restored');
      }
      return ok('keep');
    } catch (cause: unknown) {
      return err(createAerisarError('IO_FAILED', 'Fixture recovery failed', { cause, recoverable: false }));
    } finally {
      this.#busy = false;
    }
  }

  currentDigest(): string | null {
    if (this.#disposed) {
      throw new Error('Fixture disposed');
    }
    return checkedDigest(this.#path('target.asar'));
  }

  dispose(): void {
    if (this.#busy) {
      throw new Error('Cannot dispose an active fixture transaction');
    }
    if (!this.#disposed) {
      rmSync(this.#root, { recursive: true, force: true });
      this.#disposed = true;
    }
  }
}

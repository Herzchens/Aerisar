import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createAerisarError,
  extractCauseMessage,
  formatErrorSummary,
} from '../../src/contracts/errors.ts';
import {
  assertNever,
  err,
  flatMapResult,
  isErr,
  isOk,
  mapResult,
  ok,
  tryCatch,
  tryCatchAsync,
  unwrapOr,
} from '../../src/contracts/result.ts';

describe('Result and AerisarError contracts', () => {
  it('supports ok/err discriminators and combinators', () => {
    const success = ok(21);
    assert.equal(isOk(success), true);
    assert.equal(isErr(success), false);
    assert.deepEqual(
      mapResult(success, (n) => n * 2),
      ok(42),
    );
    assert.deepEqual(
      flatMapResult(success, (n) => ok(n + 1)),
      ok(22),
    );
    assert.equal(unwrapOr(success, 0), 21);

    const failure = err('boom');
    assert.equal(isOk(failure), false);
    assert.equal(isErr(failure), true);
    assert.deepEqual(
      mapResult(failure, (n: number) => n * 2),
      failure,
    );
    assert.equal(unwrapOr(failure, 99), 99);
  });

  it('captures synchronous and asynchronous throws via tryCatch', async () => {
    const syncErr = tryCatch(
      () => {
        throw new Error('sync failure');
      },
      (cause) => createAerisarError('INVALID_INPUT', 'Wrapped sync error', { cause }),
    );
    assert.equal(syncErr.ok, false);
    if (!syncErr.ok) {
      assert.equal(syncErr.error.code, 'INVALID_INPUT');
      assert.equal(syncErr.error.causeMessage, 'sync failure');
      assert.match(formatErrorSummary(syncErr.error), /\[INVALID_INPUT\] Wrapped sync error/);
    }

    const asyncOk = await tryCatchAsync(
      async () => 'done',
      (cause) => createAerisarError('IO_FAILED', 'Unexpected', { cause }),
    );
    assert.deepEqual(asyncOk, ok('done'));

    const asyncErr = await tryCatchAsync(
      async () => {
        throw 'string rejection';
      },
      (cause) => createAerisarError('IO_FAILED', 'Async failure', { cause }),
    );
    assert.equal(asyncErr.ok, false);
    if (!asyncErr.ok) {
      assert.equal(asyncErr.error.causeMessage, 'string rejection');
    }
  });

  it('handles non-primitive causes and assertNever cleanly', () => {
    assert.equal(extractCauseMessage(undefined), undefined);
    assert.equal(extractCauseMessage(null), undefined);
    assert.equal(extractCauseMessage(404), '404');
    assert.equal(extractCauseMessage({ secret: 'hidden' }), '[non-primitive cause]');

    assert.throws(() => {
      Reflect.apply(assertNever, undefined, ['unexpected']);
    }, /Unexpected value: unexpected/);
  });
});

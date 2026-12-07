import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RingBufferLogger } from '../../src/logging/logger.ts';
import {
  REDACTED_MARKER,
  isSanitizedRecord,
  redactString,
  redactValue,
} from '../../src/logging/redactor.ts';

describe('Redactor and RingBufferLogger', () => {
  it('redacts Discord tokens, auth schemes, emails, private keys, and personal home paths', () => {
    const fakeMfaToken = ['mfa', 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'].join('.');
    const fakeUserToken = [
      'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0',
      'AbCdEf',
      'GhIjKlMnOpQrStUvWxYz0123456',
    ].join('.');
    const winHomePath = [
      'C:',
      'Users',
      'alice_example',
      'Desktop',
      'PrivateProj',
      'secret.txt',
    ].join('\\');
    const posixHomePath = ['', 'home', 'alice_example', '.config', 'discord', 'Local_Storage'].join(
      '/',
    );
    const pemBlock = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAA=',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');

    const input = [
      `tok=${fakeMfaToken}`,
      `user=${fakeUserToken}`,
      'Authorization: Bearer supersecretbearervalue12345',
      'email=alice@example.org',
      winHomePath,
      posixHomePath,
      pemBlock,
    ].join(' | ');

    const redacted = redactString(input, 2000);
    assert.equal(redacted.includes(fakeMfaToken), false);
    assert.equal(redacted.includes(fakeUserToken), false);
    assert.equal(redacted.includes('supersecretbearervalue12345'), false);
    assert.equal(redacted.includes('alice@example.org'), false);
    assert.equal(redacted.includes('alice_example'), false);
    assert.equal(redacted.includes('PrivateProj'), false);
    assert.equal(redacted.includes('.config'), false);
    assert.equal(redacted.includes('Local_Storage'), false);
    assert.equal(redacted.includes('b3BlbnNzaC1rZXktdjEAAAA='), false);
    assert.equal(redacted.includes('[REDACTED:TOKEN]'), true);
    assert.equal(redacted.includes('[REDACTED:EMAIL]'), true);
    assert.equal(redacted.includes('<USER_HOME>'), true);
    assert.equal(redacted.includes('[REDACTED:PRIVATE_KEY]'), true);
  });

  it('strips sensitive object keys, handles circular graphs, and caps depth/arrays', () => {
    const circular: Record<string, unknown> = {
      safeCount: 5,
      token: 'should-not-appear',
      raw_event: { secretContent: 'hello' },
      username: 'sensitive-user',
    };
    circular['self'] = circular;

    const sanitized = redactValue(circular, { maxDepth: 4, maxArrayItems: 2 });
    assert.equal(isSanitizedRecord(sanitized), true);
    if (isSanitizedRecord(sanitized)) {
      assert.equal(sanitized['safeCount'], 5);
      assert.equal(sanitized['token'], REDACTED_MARKER);
      assert.equal(sanitized['raw_event'], REDACTED_MARKER);
      assert.equal(sanitized['username'], REDACTED_MARKER);
      assert.equal(sanitized['self'], '[Circular]');
    }

    const longArr = redactValue([1, 2, 3, 4], { maxArrayItems: 2 });
    assert.deepEqual(longArr, [1, 2, '[+2 truncated items]']);

    const deep = redactValue({ a: { b: { c: { d: 'too-deep' } } } }, { maxDepth: 2 });
    assert.deepEqual(deep, { a: { b: '[MaxDepth]' } });
  });

  it('maintains bounded ring buffer capacity and filters by minLevel', () => {
    let tick = 0;
    const logger = new RingBufferLogger({
      capacity: 16,
      minLevel: 'info',
      now: () => new Date(1_700_000_000_000 + tick++ * 1000),
    });

    assert.equal(logger.debug('test', 'ignored debug entry'), null);
    for (let i = 0; i < 20; i += 1) {
      logger.info('scope', `entry-${i}`, { index: i, password: `pw-${i}` });
    }

    const entries = logger.exportEntries();
    assert.equal(entries.length, 16);
    assert.equal(entries[0]?.message, 'entry-4');
    assert.equal(entries[15]?.message, 'entry-19');
    assert.equal(entries[15]?.context?.['password'], REDACTED_MARKER);

    logger.clear();
    assert.equal(logger.size, 0);
    assert.deepEqual(logger.exportEntries(), []);
  });
});

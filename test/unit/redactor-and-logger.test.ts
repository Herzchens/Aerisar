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
  it('redacts Discord tokens, auth schemes, emails, private keys, quoted secrets, and paths with spaces', () => {
    const fakeMfaToken = ['mfa', 'AbCdEfGhIjKlMnOpQrS-'].join('.');
    const fakeUserToken = [
      'OTk4ODc3NjY1NTQ0MzMyMjEx',
      'AbCdEf',
      'GhIjKlMnOpQrStUvWxYz012345-',
    ].join('.');
    const winHomePath = [
      'C:',
      'Users',
      'Alice Smith',
      'Desktop',
      'Private Proj',
      'secret doc.txt',
    ].join('\\');
    const winBareHome = ['C:', 'Users', 'Bob Jones'].join('\\');
    const posixHomePath = ['', 'home', 'Alice Smith', '.config', 'discord', 'Local_Storage'].join(
      '/',
    );
    const spacedClausePath = `${['', 'home', 'Alice Smith', 'My Secret Folder'].join('/')} while starting`;
    const quotedPosixPath = `'${['', 'Users', 'Alice Smith', 'Application Support', 'discord'].join('/')}'`;
    const pemBlock = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAA=',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');

    const input = [
      `tok=${fakeMfaToken}`,
      `user=${fakeUserToken}`,
      'Authorization: Bearer supersecretbearervalue12345',
      'password="hunter123"',
      `{"token":"json-secret-value","secret":'single quote secret'}`,
      'escaped="{\\"token\\":\\"escaped-secret-val\\"}"',
      'discord_token=compoundSecret123 clientSecret=compoundSecret456',
      'email=alice@example.org',
      winHomePath,
      `${winBareHome} today`,
      posixHomePath,
      spacedClausePath,
      quotedPosixPath,
      pemBlock,
    ].join(' | ');

    const redacted = redactString(input, 4000);
    assert.equal(redacted.includes(fakeMfaToken), false);
    assert.equal(redacted.includes('AbCdEfGhIjKlMnOpQrS-'), false);
    assert.equal(redacted.includes(fakeUserToken), false);
    assert.equal(redacted.includes('GhIjKlMnOpQrStUvWxYz012345-'), false);
    assert.equal(redacted.includes('supersecretbearervalue12345'), false);
    assert.equal(redacted.includes('hunter123'), false);
    assert.equal(redacted.includes('json-secret-value'), false);
    assert.equal(redacted.includes('single quote secret'), false);
    assert.equal(redacted.includes('escaped-secret-val'), false);
    assert.equal(redacted.includes('compoundSecret123'), false);
    assert.equal(redacted.includes('compoundSecret456'), false);
    assert.equal(redacted.includes('alice@example.org'), false);
    assert.equal(redacted.includes('Alice'), false);
    assert.equal(redacted.includes('Smith'), false);
    assert.equal(redacted.includes('Bob'), false);
    assert.equal(redacted.includes('Jones'), false);
    assert.equal(redacted.includes('Private Proj'), false);
    assert.equal(redacted.includes('secret doc.txt'), false);
    assert.equal(redacted.includes('My Secret Folder'), false);
    assert.equal(redacted.includes('Application Support'), false);
    assert.equal(redacted.includes('.config'), false);
    assert.equal(redacted.includes('Local_Storage'), false);
    assert.equal(redacted.includes('while starting'), true);
    assert.equal(redacted.includes('today'), true);
    assert.equal(redacted.includes('b3BlbnNzaC1rZXktdjEAAAA='), false);
    assert.equal(redacted.includes('[REDACTED:TOKEN]'), true);
    assert.equal(redacted.includes('[REDACTED:EMAIL]'), true);
    assert.equal(redacted.includes('<USER_HOME>'), true);
    assert.equal(redacted.includes('[REDACTED:PRIVATE_KEY]'), true);
  });

  it('strips sensitive object keys, handles circular graphs, and caps depth/arrays', () => {
    const circular: Record<string, unknown> = {
      safeCount: 5,
      causeMessage: 'non-sensitive diagnostic text',
      token: 'should-not-appear',
      discordToken: 'compound-secret-token',
      rawMessage: 'private chat content',
      raw_event: { secretContent: 'hello' },
      username: 'sensitive-user',
      rawBuffer: Buffer.from('secret-bytes'),
      recordedAt: new Date('2026-12-07T00:00:00.000Z'),
    };
    circular['self'] = circular;

    const sanitized = redactValue(circular, {
      maxDepth: 4,
      maxArrayItems: 2,
      allowedKeys: new Set(['safeCount', 'discordToken', 'rawMessage', 'rawBuffer', 'self']),
    });
    assert.equal(isSanitizedRecord(sanitized), true);
    if (isSanitizedRecord(sanitized)) {
      assert.equal(sanitized['safeCount'], 5);
      assert.equal(sanitized['causeMessage'], 'non-sensitive diagnostic text');
      assert.equal(sanitized['token'], REDACTED_MARKER);
      assert.equal(sanitized['discordToken'], REDACTED_MARKER);
      assert.equal(sanitized['rawMessage'], REDACTED_MARKER);
      assert.equal(sanitized['raw_event'], REDACTED_MARKER);
      assert.equal(sanitized['username'], REDACTED_MARKER);
      assert.equal(sanitized['rawBuffer'], '[Binary data (12 bytes)]');
      assert.equal(sanitized['recordedAt'], '2026-12-07T00:00:00.000Z');
      assert.equal(sanitized['self'], '[Circular]');
    }

    const longArr = redactValue([1, 2, 3, 4], { maxArrayItems: 2 });
    assert.deepEqual(longArr, [1, 2, '[+2 truncated items]']);

    const deep = redactValue(
      { a: { b: { c: { d: 'too-deep' } } } },
      { maxDepth: 2, allowedKeys: new Set(['a', 'b', 'c', 'd']) },
    );
    assert.deepEqual(deep, { a: { b: '[MaxDepth]' } });
  });

  it('omits dynamic keys, avoids getters, and bounds aggregate redaction work', () => {
    let getterCalls = 0;
    const dynamic = {
      'someone@example.invalid': 'secret value',
      unknownPersonalLabel: 'private value',
      get count() {
        getterCalls += 1;
        return 42;
      },
    };
    const sanitized = redactValue(dynamic);
    const encoded = JSON.stringify(sanitized);
    assert.equal(encoded.includes('someone@example.invalid'), false);
    assert.equal(encoded.includes('unknownPersonalLabel'), false);
    assert.equal(encoded.includes('private value'), false);
    assert.equal(getterCalls, 0);
    assert.match(encoded, /Accessor omitted/);
    const wide = Array.from({ length: 32 }, () => Array.from({ length: 32 }, () => 'x'));
    const bounded = redactValue(wide, { maxNodes: 20 });
    assert.match(JSON.stringify(bounded), /budget exhausted/);
    assert.ok(JSON.stringify(redactValue(wide, { maxOutputChars: 32 })).length <= 34);
    assert.equal(redactString('x'.repeat(9000)), '[REDACTED:OVERSIZE]');
  });

  it('isolates callbacks and prevents mutation of retained log entries', () => {
    const logger = new RingBufferLogger({
      onEntry: (entry) => {
        Object.assign(entry, { message: 'callback mutation' });
        throw new Error('callback failed');
      },
    });
    const returned = logger.info('test', 'original', { password: 'secret' });
    assert.ok(returned);
    Object.assign(returned, { message: 'caller mutation' });
    const exported = logger.exportEntries()[0];
    assert.ok(exported);
    Object.assign(exported, { message: 'export mutation' });
    assert.equal(logger.exportEntries()[0]?.message, 'original');
    assert.equal(logger.exportEntries()[0]?.context?.['password'], REDACTED_MARKER);
    assert.equal(logger.callbackFailureCount, 1);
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

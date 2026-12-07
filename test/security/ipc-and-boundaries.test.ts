import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  assertSafeJsonStructure,
  validateIpcChannel,
  validateIpcSender,
} from '../../src/contracts/ipc.ts';
import {
  buildAsarFixture,
  validateAsarArchiveEntryPath,
} from '../../src/packaging/asar-packager.ts';
import {
  parseSha256Sums,
  validateSafeRelativeFilename,
  verifySha256SumsInDirectory,
} from '../../src/packaging/checksums.ts';
import { validateReleaseManifest } from '../../src/packaging/manifest.ts';

describe('Security boundaries: IPC, prototype pollution, path traversal, and integrity', () => {
  it('enforces IPC channel allowlist and strict sender origin/URL rules', () => {
    assert.equal(validateIpcChannel('aerisar:config:get').ok, true);
    assert.equal(validateIpcChannel('aerisar:arbitrary:exec').ok, false);
    assert.equal(validateIpcChannel(123).ok, false);

    assert.equal(
      validateIpcSender({
        frameOrigin: 'https://discord.com',
        frameUrl: 'https://discord.com/channels/@me',
        isMainFrame: true,
        webContentsType: 'window',
      }).ok,
      true,
    );
    assert.equal(
      validateIpcSender({
        frameOrigin: 'https://canary.discord.com',
        frameUrl: 'https://canary.discord.com/channels/@me',
        isMainFrame: true,
        webContentsType: 'window',
      }).ok,
      true,
    );
    assert.equal(
      validateIpcSender({
        frameOrigin: 'aerisar://settings',
        frameUrl: 'aerisar://settings/index.html',
        isMainFrame: true,
        webContentsType: 'window',
      }).ok,
      true,
    );

    // Reject arbitrary subdomains, arbitrary aerisar hosts, arbitrary file:// URLs, and mismatches
    assert.equal(
      validateIpcSender({
        frameOrigin: 'https://cdn.discord.com',
        frameUrl: 'https://cdn.discord.com/attachments/evil.html',
        isMainFrame: true,
        webContentsType: 'window',
      }).ok,
      false,
    );
    assert.equal(
      validateIpcSender({
        frameOrigin: 'aerisar://untrusted',
        frameUrl: 'aerisar://untrusted/index.html',
        isMainFrame: true,
        webContentsType: 'window',
      }).ok,
      false,
    );
    assert.equal(
      validateIpcSender({
        frameOrigin: 'null',
        frameUrl: 'file:///tmp/untrusted.html',
        isMainFrame: true,
        webContentsType: 'window',
      }).ok,
      false,
    );

    const trustedFile = 'file:///app/aerisar/settings.html';
    assert.equal(
      validateIpcSender(
        {
          frameOrigin: 'null',
          frameUrl: trustedFile,
          isMainFrame: true,
          webContentsType: 'window',
        },
        { trustedLocalFileUrls: new Set([trustedFile]) },
      ).ok,
      true,
    );
    assert.equal(
      validateIpcSender(
        {
          frameOrigin: 'null',
          frameUrl: `${trustedFile}?override=1`,
          isMainFrame: true,
          webContentsType: 'window',
        },
        { trustedLocalFileUrls: new Set([trustedFile]) },
      ).ok,
      false,
    );
    assert.equal(
      validateIpcSender(
        {
          frameOrigin: 'null',
          frameUrl: 'file://attacker.example/app/aerisar/settings.html',
          isMainFrame: true,
          webContentsType: 'window',
        },
        { trustedLocalFileUrls: new Set([trustedFile]) },
      ).ok,
      false,
    );

    assert.equal(
      validateIpcSender({
        frameOrigin: 'https://evil.example',
        frameUrl: 'https://evil.example/payload',
        isMainFrame: true,
        webContentsType: 'window',
      }).ok,
      false,
    );
    assert.equal(
      validateIpcSender({
        frameOrigin: 'https://discord.com',
        frameUrl: 'https://discord.com/channels/@me',
        isMainFrame: false,
        webContentsType: 'window',
      }).ok,
      false,
    );
    assert.equal(
      validateIpcSender({
        frameOrigin: 'https://discord.com',
        frameUrl: 'https://discord.com/channels/@me',
        isMainFrame: true,
        webContentsType: 'webview',
      }).ok,
      false,
    );
  });

  it('rejects prototype pollution, deep recursion, and circular IPC JSON structures', () => {
    const parsedProto = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    const protoRes = assertSafeJsonStructure(parsedProto);
    assert.equal(protoRes.ok, false);
    if (!protoRes.ok) {
      assert.equal(protoRes.error.code, 'PROTOTYPE_POLLUTION_REJECTED');
    }

    const ctorRes = assertSafeJsonStructure({ constructor: { prototype: {} } });
    assert.equal(ctorRes.ok, false);
    if (!ctorRes.ok) {
      assert.equal(ctorRes.error.code, 'PROTOTYPE_POLLUTION_REJECTED');
    }

    const customProto = Object.assign(Object.create({ sneaky: 1 }), { a: 1 }) as unknown;
    assert.equal(assertSafeJsonStructure(customProto).ok, false);

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    assert.equal(assertSafeJsonStructure(circular).ok, false);

    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 12; i += 1) {
      deep = { nested: deep };
    }
    assert.equal(assertSafeJsonStructure(deep).ok, false);
  });

  it('rejects path traversal in checksums, manifests, and ASAR entry names', async () => {
    for (const badPath of [
      '../escape.txt',
      'sub/../../escape.txt',
      '/etc/passwd',
      'C:\\Windows\\System32\\cmd.exe',
      'bad\\slash.txt',
      'nul\0byte.txt',
    ]) {
      assert.equal(validateSafeRelativeFilename(badPath).ok, false, badPath);
      assert.equal(validateAsarArchiveEntryPath(badPath).ok, false, badPath);
    }

    for (const disallowedAsarFile of [
      'Aerisar.md',
      'GEMINI.md',
      'CLAUDE.md',
      'PROGRESS.md',
      'node_modules',
      '.env',
      'random.ts',
    ]) {
      assert.equal(validateAsarArchiveEntryPath(disallowedAsarFile).ok, false, disallowedAsarFile);
    }

    const badSums = parseSha256Sums(`${'a'.repeat(64)}  ../outside.asar\n`);
    assert.equal(badSums.ok, false);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-sec-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'app.asar'), 'legit-bytes', 'utf8');
      const wrongHash = `${'0'.repeat(64)}  app.asar\n`;
      const verifyMismatch = await verifySha256SumsInDirectory(tmpDir, wrongHash);
      assert.equal(verifyMismatch.ok, false);
      if (!verifyMismatch.ok) {
        assert.equal(verifyMismatch.error.code, 'INTEGRITY_MISMATCH');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    const badManifest = validateReleaseManifest({
      schemaVersion: 1,
      name: 'aerisar',
      version: '0.1.0',
      channel: 'dev',
      commitSha: 'abcdef1',
      license: 'MIT',
      supportedPlatforms: ['win32'],
      supportedDiscordHosts: ['1.0.9271'],
      supportedElectronRange: '>=33.0.0',
      artifacts: [],
    });
    assert.equal(badManifest.ok, false);

    const dupManifest = validateReleaseManifest({
      schemaVersion: 1,
      name: 'aerisar',
      version: '0.1.0',
      channel: 'dev',
      commitSha: 'abcdef1',
      license: 'AGPL-3.0-only',
      supportedPlatforms: ['win32'],
      supportedDiscordHosts: ['1.0.9271'],
      supportedElectronRange: '>=33.0.0',
      artifacts: [
        { filename: 'app.asar', sha256: 'a'.repeat(64), byteLength: 10 },
        { filename: 'app.asar', sha256: 'b'.repeat(64), byteLength: 20 },
      ],
    });
    assert.equal(dupManifest.ok, false);
    if (!dupManifest.ok) {
      assert.equal(dupManifest.error.code, 'SCHEMA_VALIDATION_FAILED');
    }

    const badHostManifest = validateReleaseManifest({
      schemaVersion: 1,
      name: 'aerisar',
      version: '0.1.0',
      channel: 'dev',
      commitSha: 'abcdef1',
      license: 'AGPL-3.0-only',
      supportedPlatforms: ['win32'],
      supportedDiscordHosts: ['evil.example.com'],
      supportedElectronRange: '>=33.0.0',
      artifacts: [],
    });
    assert.equal(badHostManifest.ok, false);

    const badElectronRangeManifest = validateReleaseManifest({
      schemaVersion: 1,
      name: 'aerisar',
      version: '0.1.0',
      channel: 'dev',
      commitSha: 'abcdef1',
      license: 'AGPL-3.0-only',
      supportedPlatforms: ['win32'],
      supportedDiscordHosts: ['1.0.9271'],
      supportedElectronRange: 'arbitrary-string',
      artifacts: [],
    });
    assert.equal(badElectronRangeManifest.ok, false);
  });

  it('refuses packaging directly into live Discord-like resource paths', async () => {
    const fakeLiveDir = path.join(os.tmpdir(), 'Discord', 'app-1.0.9271', 'resources');
    const res = await buildAsarFixture({
      outputDir: fakeLiveDir,
      version: '0.1.0-alpha.0',
      channel: 'dev',
      commitSha: 'abcdef1',
      bundleCode: Buffer.from('module.exports = {};\n', 'utf8'),
      licenseText: Buffer.from('AGPL-3.0\n', 'utf8'),
      noticeText: Buffer.from('NOTICE\n', 'utf8'),
      creditsText: Buffer.from('CREDITS\n', 'utf8'),
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, 'PATH_TRAVERSAL_REJECTED');
    }
  });
});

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
  buildAsarFixtureFromEntries,
  validateAsarArchiveEntryPath,
} from '../../src/packaging/asar-packager.ts';
import {
  computeSha256Hex,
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
      validateIpcSender(
        {
          frameOrigin: 'https://evil.example',
          frameUrl: trustedFile,
          isMainFrame: true,
          webContentsType: 'window',
        },
        { trustedLocalFileUrls: new Set([trustedFile]) },
      ).ok,
      false,
    );
    const uncFourSlash = 'file:////attacker.example/share/evil.html';
    assert.equal(
      validateIpcSender(
        {
          frameOrigin: 'null',
          frameUrl: uncFourSlash,
          isMainFrame: true,
          webContentsType: 'window',
        },
        { trustedLocalFileUrls: new Set([uncFourSlash]) },
      ).ok,
      false,
    );
    assert.equal(
      validateIpcSender(
        {
          frameOrigin: 'null',
          frameUrl: 'file:///app/aerisar/%2e%2e/settings.html',
          isMainFrame: true,
          webContentsType: 'window',
        },
        { trustedLocalFileUrls: new Set(['file:///app/aerisar/%2e%2e/settings.html']) },
      ).ok,
      false,
    );
    assert.equal(
      validateIpcSender({
        frameOrigin: 'aerisar://settings',
        frameUrl: 'aerisar://settings\\@evil.com/index.html',
        isMainFrame: true,
        webContentsType: 'window',
      }).ok,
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

    // Reject oversized arrays exceeding node cap, extra non-index array properties, and prototype-polluted arrays
    assert.equal(assertSafeJsonStructure(Array.from({ length: 600 }, () => 1)).ok, false);

    const extraPropArray = Object.assign([1, 2], { sneaky: 'extra' }) as unknown;
    assert.equal(assertSafeJsonStructure(extraPropArray).ok, false);

    const pollutedArray: unknown[] = [1, 2];
    Object.defineProperty(pollutedArray, '__proto__', {
      value: { polluted: true },
      enumerable: false,
      configurable: true,
    });
    const pollutedArrayRes = assertSafeJsonStructure(pollutedArray);
    assert.equal(pollutedArrayRes.ok, false);
    if (!pollutedArrayRes.ok) {
      assert.equal(pollutedArrayRes.error.code, 'PROTOTYPE_POLLUTION_REJECTED');
    }

    // Allow non-circular shared DAG objects within node bounds
    const sharedLeaf = { ok: true };
    assert.equal(assertSafeJsonStructure({ a: sharedLeaf, b: sharedLeaf }).ok, true);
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

      // Reject symlink entries and symlinked ancestor directories during checksum verification
      const outsideDir = path.join(tmpDir, 'outside');
      const verifyDir = path.join(tmpDir, 'verify-root');
      await fs.mkdir(outsideDir);
      await fs.mkdir(verifyDir);
      const outsideBytes = Buffer.from('escaped-payload', 'utf8');
      await fs.writeFile(path.join(outsideDir, 'artifact.bin'), outsideBytes);
      const outsideHash = computeSha256Hex(outsideBytes);

      const linkEntry = path.join(verifyDir, 'linked.asar');
      await fs.symlink(outsideDir, linkEntry, process.platform === 'win32' ? 'junction' : 'dir');
      const linkSums = `${'a'.repeat(64)}  linked.asar\n`;
      const symlinkVerify = await verifySha256SumsInDirectory(verifyDir, linkSums);
      assert.equal(symlinkVerify.ok, false);
      if (!symlinkVerify.ok) {
        assert.equal(symlinkVerify.error.code, 'PATH_TRAVERSAL_REJECTED');
      }

      const ancestorSymlinkVerify = await verifySha256SumsInDirectory(
        verifyDir,
        `${outsideHash}  linked.asar/artifact.bin\n`,
      );
      assert.equal(ancestorSymlinkVerify.ok, false);
      if (!ancestorSymlinkVerify.ok) {
        assert.equal(ancestorSymlinkVerify.error.code, 'PATH_TRAVERSAL_REJECTED');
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

    // Reject ASAR packages missing LICENSE/NOTICE/CREDITS.md or mismatched package/manifest metadata
    const asarCheckTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-asar-check-'));
    try {
      const incompleteAsar = await buildAsarFixtureFromEntries(
        path.join(asarCheckTmp, 'missing-legal'),
        [
          {
            archivePath: 'package.json',
            content: Buffer.from(
              JSON.stringify({
                name: 'aerisar-runtime',
                version: '0.1.0',
                main: 'index.js',
                license: 'AGPL-3.0-only',
              }),
            ),
          },
          { archivePath: 'index.js', content: Buffer.from('module.exports = {};\n') },
          {
            archivePath: 'aerisar-manifest.json',
            content: Buffer.from(
              JSON.stringify({
                schemaVersion: 1,
                name: 'aerisar',
                version: '0.1.0',
                channel: 'dev',
                commitSha: 'abcdef1',
                license: 'AGPL-3.0-only',
                supportedPlatforms: ['win32'],
                supportedDiscordHosts: ['1.0.9271'],
                supportedElectronRange: '>=33.0.0',
                artifacts: [],
              }),
            ),
          },
        ],
        {
          version: '0.1.0',
          channel: 'dev',
          commitSha: 'abcdef1',
          supportedPlatforms: ['win32'],
          supportedDiscordHosts: ['1.0.9271'],
          supportedElectronRange: '>=33.0.0',
        },
      );
      assert.equal(incompleteAsar.ok, false);
      if (!incompleteAsar.ok) {
        assert.equal(incompleteAsar.error.code, 'PACKAGING_FAILED');
      }

      const mismatchedEmbeddedAsar = await buildAsarFixtureFromEntries(
        path.join(asarCheckTmp, 'mismatch-host'),
        [
          {
            archivePath: 'package.json',
            content: Buffer.from(
              JSON.stringify({
                name: 'aerisar-runtime',
                version: '0.1.0',
                main: 'index.js',
                license: 'MIT',
              }),
            ),
          },
          { archivePath: 'index.js', content: Buffer.from('module.exports = {};\n') },
          { archivePath: 'LICENSE', content: Buffer.from('AGPL-3.0\n') },
          { archivePath: 'NOTICE', content: Buffer.from('NOTICE\n') },
          { archivePath: 'CREDITS.md', content: Buffer.from('CREDITS\n') },
          {
            archivePath: 'aerisar-manifest.json',
            content: Buffer.from(
              JSON.stringify({
                schemaVersion: 1,
                name: 'aerisar',
                version: '0.1.0',
                channel: 'dev',
                commitSha: 'abcdef1',
                license: 'AGPL-3.0-only',
                supportedPlatforms: ['win32'],
                supportedDiscordHosts: ['1.0.9271'],
                supportedElectronRange: '>=33.0.0',
                artifacts: [],
              }),
            ),
          },
        ],
        {
          version: '0.1.0',
          channel: 'dev',
          commitSha: 'abcdef1',
          supportedPlatforms: ['win32'],
          supportedDiscordHosts: ['1.0.9271'],
          supportedElectronRange: '>=33.0.0',
        },
      );
      assert.equal(mismatchedEmbeddedAsar.ok, false);
    } finally {
      await fs.rm(asarCheckTmp, { recursive: true, force: true });
    }
  });

  it('refuses packaging directly into live Discord-like resource paths', async () => {
    const fakeLivePaths = [
      path.join(os.tmpdir(), 'Discord', 'app-1.0.9271', 'resources'),
      path.join(os.tmpdir(), 'usr', 'share', 'discord', 'resources'),
      path.join(os.tmpdir(), 'Applications', 'Discord.app', 'Contents', 'Resources'),
    ];
    for (const fakeLiveDir of fakeLivePaths) {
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
      assert.equal(res.ok, false, fakeLiveDir);
      if (!res.ok) {
        assert.equal(res.error.code, 'PATH_TRAVERSAL_REJECTED');
      }
    }

    // Reject symlinked alias directories that point to a live Discord installation
    const aliasRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-alias-'));
    try {
      const targetLive = path.join(aliasRoot, 'Discord', 'app-1.0.9271', 'resources');
      const aliasOut = path.join(aliasRoot, 'safe-looking-link');
      await fs.mkdir(targetLive, { recursive: true });
      await fs.symlink(targetLive, aliasOut, process.platform === 'win32' ? 'junction' : 'dir');

      for (const candidateOut of [aliasOut, path.join(aliasOut, 'nested')]) {
        const aliasRes = await buildAsarFixture({
          outputDir: candidateOut,
          version: '0.1.0-alpha.0',
          channel: 'dev',
          commitSha: 'abcdef1',
          bundleCode: Buffer.from('module.exports = {};\n', 'utf8'),
          licenseText: Buffer.from('AGPL-3.0\n', 'utf8'),
          noticeText: Buffer.from('NOTICE\n', 'utf8'),
          creditsText: Buffer.from('CREDITS\n', 'utf8'),
        });
        assert.equal(aliasRes.ok, false, candidateOut);
        if (!aliasRes.ok) {
          assert.equal(aliasRes.error.code, 'PATH_TRAVERSAL_REJECTED');
        }
      }
    } finally {
      await fs.rm(aliasRoot, { recursive: true, force: true });
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CrashLoopGuard } from '../../src/compatibility/crash-loop.ts';
import { readAsarIndex } from '../../src/compatibility/asar-reader.ts';
import { resolveSafeDirectoryPath } from '../../src/compatibility/path-guards.ts';
import {
  installOrUpdateAerisar,
  recoverPendingTransaction,
  uninstallAerisar,
} from '../../src/compatibility/transactions.ts';
import { loadConfigStoreFromFile } from '../../src/config/persistence.ts';
import { validateIpcChannel } from '../../src/contracts/ipc.ts';
import { buildAsarFixture } from '../../src/packaging/asar-packager.ts';

function buildCorruptAsarWithPathTraversalHeader(
  targetPath: string,
  entryName: string,
): Promise<void> {
  const headerJson = JSON.stringify({
    files: {
      [entryName]: { size: 4, offset: '0' },
    },
  });
  const jsonBuf = Buffer.from(headerJson, 'utf8');
  const padding = (4 - (jsonBuf.byteLength % 4)) % 4;
  const headerPicklePayloadSize = 4 + jsonBuf.byteLength + padding;
  const headerSize = 4 + headerPicklePayloadSize;

  const out = Buffer.alloc(8 + headerSize + 4);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerSize, 4);
  out.writeUInt32LE(headerPicklePayloadSize, 8);
  out.writeUInt32LE(jsonBuf.byteLength, 12);
  jsonBuf.copy(out, 16);
  return fs.writeFile(targetPath, out);
}

describe('Security boundaries (Phase 1): live Discord guards, symlink isolation, and ASAR header validation', () => {
  it('validates new Phase 1 IPC channels in strict allowlist', () => {
    assert.equal(validateIpcChannel('aerisar:compatibility:status').ok, true);
    assert.equal(validateIpcChannel('aerisar:diagnostics:probe').ok, true);
    assert.equal(validateIpcChannel('aerisar:transaction:install').ok, false);
  });

  it('refuses live Discord directories across transactions, config persistence, and crash-loop state', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-p1-sec-'));
    try {
      const releaseDir = path.join(tmpDir, 'release');
      const pkgRes = await buildAsarFixture({
        outputDir: releaseDir,
        version: '0.1.0-alpha.0',
        channel: 'dev',
        commitSha: '1234567890abcdef',
        bundleCode: Buffer.from(
          'module.exports = { bootPhase0Fixture: () => ({ ok: true, value: { observeOnly: true } }) };\n',
        ),
        licenseText: Buffer.from('AGPL-3.0-only\n'),
        noticeText: Buffer.from('Aerisar OpenAsar GooseMod\nItztli Herzchen (Herzchens)\n'),
        creditsText: Buffer.from('Aerisar OpenAsar GooseMod\nItztli Herzchen (Herzchens)\n'),
      });
      assert.equal(pkgRes.ok, true);

      const livePaths = [
        path.join(tmpDir, 'Discord', 'app-1.0.9271', 'resources'),
        path.join(tmpDir, 'usr', 'share', 'discord', 'resources'),
        path.join(tmpDir, 'Applications', 'Discord.app', 'Contents', 'Resources'),
      ];

      for (const liveDir of livePaths) {
        await fs.mkdir(liveDir, { recursive: true });
        const installRes = await installOrUpdateAerisar({
          resourcesDir: liveDir,
          releaseDir,
        });
        assert.equal(installRes.ok, false);
        if (!installRes.ok) {
          assert.equal(installRes.error.code, 'PATH_TRAVERSAL_REJECTED');
        }

        const uninstallRes = await uninstallAerisar({ resourcesDir: liveDir });
        assert.equal(uninstallRes.ok, false);
        if (!uninstallRes.ok) {
          assert.equal(uninstallRes.error.code, 'PATH_TRAVERSAL_REJECTED');
        }

        const recoverRes = await recoverPendingTransaction({ resourcesDir: liveDir });
        assert.equal(recoverRes.ok, false);
        if (!recoverRes.ok) {
          assert.equal(recoverRes.error.code, 'PATH_TRAVERSAL_REJECTED');
        }

        const cfgRes = loadConfigStoreFromFile({
          filePath: path.join(liveDir, 'config.json'),
        });
        assert.equal(cfgRes.ok, false);
        if (!cfgRes.ok) {
          assert.equal(cfgRes.error.code, 'PATH_TRAVERSAL_REJECTED');
        }

        const crashRes = await new CrashLoopGuard({ stateDir: liveDir }).recordBootAttempt();
        assert.equal(crashRes.ok, false);
        if (!crashRes.ok) {
          assert.equal(crashRes.error.code, 'PATH_TRAVERSAL_REJECTED');
        }
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects symlinked/junctioned resources/state directories and malicious ASAR headers', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-p1-sym-'));
    try {
      const outsideDir = path.join(tmpDir, 'outside-dir');
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.writeFile(path.join(outsideDir, 'config.json'), '{}', 'utf8');

      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      const junctionStateDir = path.join(tmpDir, 'state-junction');
      await fs.symlink(outsideDir, junctionStateDir, linkType);

      const symCfg = loadConfigStoreFromFile({
        filePath: path.join(junctionStateDir, 'config.json'),
      });
      assert.equal(symCfg.ok, false);
      if (!symCfg.ok) {
        assert.equal(symCfg.error.code, 'PATH_TRAVERSAL_REJECTED');
      }

      const symCrash = await new CrashLoopGuard({ stateDir: junctionStateDir }).recordBootAttempt();
      assert.equal(symCrash.ok, false);
      if (!symCrash.ok) {
        assert.equal(symCrash.error.code, 'PATH_TRAVERSAL_REJECTED');
      }

      // Intermediate symlink ancestor with pre-existing descendants must also be rejected
      const existingNested = path.join(outsideDir, 'existing-nested', 'deep');
      await fs.mkdir(existingNested, { recursive: true });
      const nestedViaJunction = path.join(junctionStateDir, 'existing-nested', 'deep');
      const nestedDirCheck = await resolveSafeDirectoryPath(nestedViaJunction);
      assert.equal(nestedDirCheck.ok, false);
      if (!nestedDirCheck.ok) {
        assert.equal(nestedDirCheck.error.code, 'PATH_TRAVERSAL_REJECTED');
      }
      const nestedCfg = loadConfigStoreFromFile({
        filePath: path.join(nestedViaJunction, 'config.json'),
      });
      assert.equal(nestedCfg.ok, false);
      if (!nestedCfg.ok) {
        assert.equal(nestedCfg.error.code, 'PATH_TRAVERSAL_REJECTED');
      }
      const nestedCrash = await new CrashLoopGuard({
        stateDir: nestedViaJunction,
      }).recordBootAttempt();
      assert.equal(nestedCrash.ok, false);
      if (!nestedCrash.ok) {
        assert.equal(nestedCrash.error.code, 'PATH_TRAVERSAL_REJECTED');
      }

      const txParent = path.join(tmpDir, 'fixture-res');
      await fs.mkdir(txParent, { recursive: true });
      await fs.symlink(outsideDir, path.join(txParent, '.aerisar-tx'), linkType);
      const recoverJunction = await recoverPendingTransaction({ resourcesDir: txParent });
      assert.equal(recoverJunction.ok, false);
      if (!recoverJunction.ok) {
        assert.equal(recoverJunction.error.code, 'PATH_TRAVERSAL_REJECTED');
      }

      // Reject ASAR header entries containing path traversal or prototype keys
      const badTraversalAsar = path.join(tmpDir, 'traversal.asar');
      await buildCorruptAsarWithPathTraversalHeader(badTraversalAsar, '..');
      const traversalRes = await readAsarIndex(badTraversalAsar);
      assert.equal(traversalRes.ok, false);
      if (!traversalRes.ok) {
        assert.equal(traversalRes.error.code, 'PATH_TRAVERSAL_REJECTED');
      }

      const badProtoAsar = path.join(tmpDir, 'proto.asar');
      await buildCorruptAsarWithPathTraversalHeader(badProtoAsar, '__proto__');
      const protoRes = await readAsarIndex(badProtoAsar);
      assert.equal(protoRes.ok, false);
      if (!protoRes.ok) {
        assert.equal(protoRes.error.code, 'PATH_TRAVERSAL_REJECTED');
      }

      // Reject ASAR symlink entry inside ASAR header JSON
      const symlinkEntryHeader = JSON.stringify({
        files: {
          'escape.txt': { link: '../outside.txt' },
        },
      });
      const jsonBuf = Buffer.from(symlinkEntryHeader, 'utf8');
      const pad = (4 - (jsonBuf.byteLength % 4)) % 4;
      const headerPayload = 4 + jsonBuf.byteLength + pad;
      const headerSize = 4 + headerPayload;
      const symAsar = Buffer.alloc(8 + headerSize);
      symAsar.writeUInt32LE(4, 0);
      symAsar.writeUInt32LE(headerSize, 4);
      symAsar.writeUInt32LE(headerPayload, 8);
      symAsar.writeUInt32LE(jsonBuf.byteLength, 12);
      jsonBuf.copy(symAsar, 16);
      const badSymAsar = path.join(tmpDir, 'symlink-entry.asar');
      await fs.writeFile(badSymAsar, symAsar);
      const symEntryRes = await readAsarIndex(badSymAsar);
      assert.equal(symEntryRes.ok, false);
      if (!symEntryRes.ok) {
        assert.equal(symEntryRes.error.code, 'PATH_TRAVERSAL_REJECTED');
      }

      // Reject tampered journal paths and refuse stealing an active-PID lock even when old
      const maliciousResDir = path.join(tmpDir, 'malicious-journal', 'resources');
      const maliciousTxDir = path.join(maliciousResDir, '.aerisar-tx');
      await fs.mkdir(maliciousTxDir, { recursive: true });
      await fs.writeFile(path.join(maliciousResDir, 'app.asar'), Buffer.from('existing'));
      await fs.writeFile(path.join(tmpDir, 'evil.asar'), Buffer.from('evil-payload'));
      await fs.writeFile(
        path.join(maliciousTxDir, 'journal.json'),
        JSON.stringify({
          schemaVersion: 1,
          txId: 'evil-tx',
          operation: 'install',
          phase: 'swapped',
          targetFile: 'app.asar',
          sourceTopology: 'stock',
          previousTargetKind: 'stock',
          expectedTargetSha256: 'a'.repeat(64),
          preInstallBackupRelativePath: '../../evil.asar',
          preInstallBackupSha256: 'b'.repeat(64),
          stagedRelativePath: null,
          stockBackupSha256: 'c'.repeat(64),
          preservedMode: 0o644,
          startedAt: new Date(1000).toISOString(),
          updatedAt: new Date(2000).toISOString(),
        }),
      );
      const evilRecover = await recoverPendingTransaction({ resourcesDir: maliciousResDir });
      assert.equal(evilRecover.ok, false);
      if (!evilRecover.ok) {
        assert.equal(evilRecover.error.code, 'INTEGRITY_MISMATCH');
      }

      await fs.writeFile(
        path.join(maliciousTxDir, 'install.lock'),
        JSON.stringify({
          pid: process.pid,
          txId: 'long-running-live-tx',
          acquiredAt: new Date(0).toISOString(),
          acquiredAtMs: 1,
        }),
      );
      const liveLockRecover = await recoverPendingTransaction({
        resourcesDir: maliciousResDir,
        staleLockMaxAgeMs: 1,
      });
      assert.equal(liveLockRecover.ok, false);
      if (!liveLockRecover.ok) {
        assert.equal(liveLockRecover.error.code, 'LOCK_CONTENTION');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// Isolated Electron integration check. Needs a locally provided Electron executable:
//   AERISAR_ELECTRON=<path to electron> node test/electron/run.mjs
// It never downloads anything, uses a temporary profile and blocks name resolution.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createPackageFromStreams } from '@electron/asar';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const electron = process.env.AERISAR_ELECTRON;
if (!electron) {
  process.stderr.write('Set AERISAR_ELECTRON to an Electron executable.\n');
  process.exit(2);
}
execFileSync(process.execPath, [path.join(repo, 'scripts', 'package-asar.mjs')], {
  cwd: repo,
  stdio: 'ignore',
});

async function pack(file, files) {
  await createPackageFromStreams(
    file,
    Object.entries(files).map(([name, text]) => ({
      type: 'file',
      path: name,
      unpacked: false,
      stat: { mode: 0o644, size: Buffer.byteLength(text) },
      streamGenerator: () => Readable.from(Buffer.from(text)),
    })),
  );
}

const factory = (
  await fs.readFile(path.join(repo, 'test', 'fixtures', 'nowplaying-factory.txt'), 'utf8')
).trim();
const webScript = `(() => {
  const modules = {
    ${factory},
    1: (m) => { m.exports = { $: { CUSTOM_STATUS: 4 } }; },
    2: (m) => { class Store { constructor(_, table) { globalThis.handlers = table; } } m.exports = { A: { Store } }; },
    3: (m) => { m.exports = { h: {} }; },
    4: (m) => { m.exports = { A: (activity) => activity.game }; },
  };
  let store;
  const load = (id) => { const module = { exports: {} }; modules[id](module, module.exports, load); return module.exports; };
  load.d = (_e, _m, getters) => { store = getters.A; };
  load.m = modules;
  load(4242);
  const changed = globalThis.handlers.PRESENCE_UPDATES({
    updates: [{ user: { id: '1' }, activities: [{ type: 0, game: 'g' }] }],
  });
  globalThis.fixtureResult = { changed, playing: Object.keys(store.usersPlaying), patched: String(modules[4242]).includes('$aer') };
})();`;

async function scenario(hostVersion, extraEnv = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-electron-')));
  const resources = path.join(root, 'app-1.0.9271', 'resources');
  await fs.mkdir(resources, { recursive: true });
  await fs.copyFile(
    path.join(repo, 'dist', 'release', 'app.asar'),
    path.join(resources, 'app.asar'),
  );
  await pack(path.join(resources, 'aerisar-stock.asar'), {
    'package.json': '{"name":"discord","main":"bundle.js"}',
    'bundle.js': await fs.readFile(path.join(here, 'stock-main.cjs'), 'utf8'),
  });
  await fs.writeFile(
    path.join(resources, 'build_info.json'),
    JSON.stringify({ releaseChannel: 'stable', version: hostVersion }),
  );
  const state = path.join(root, 'appdata', 'Aerisar', 'stable');
  await fs.mkdir(state, { recursive: true });
  await fs.writeFile(
    path.join(state, 'config.json'),
    JSON.stringify({
      schemaVersion: 1,
      allowExperimental: true,
      startupMode: 'quick-start',
      tweakOverrides: { 'OPT-001': 'enabled' },
    }),
  );
  await fs.mkdir(path.join(root, 'appdata', 'discord'), { recursive: true });
  await fs.writeFile(path.join(root, 'appdata', 'discord', 'settings.json'), '{}');
  await fs.writeFile(
    path.join(root, 'page.html'),
    '<!doctype html><meta charset="utf-8"><script src="/assets/web.js"></script>',
  );
  await fs.writeFile(path.join(root, 'web.js'), webScript);

  await build({
    entryPoints: [path.join(repo, 'src', 'diagnostics', 'memory.ts')],
    outfile: path.join(root, 'sampler.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  await fs.copyFile(path.join(here, 'sampler-checks.cjs'), path.join(root, 'sampler-checks.cjs'));

  const env = { ...process.env, AERISAR_FIXTURE_ROOT: root, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.DISCORD_USER_DATA_DIR;
  const run = spawnSync(
    electron,
    [
      path.join(here, 'launcher.cjs'),
      `--user-data-dir=${path.join(root, 'userdata')}`,
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--aerisar-settings',
    ],
    { env, encoding: 'utf8', timeout: 120_000 },
  );
  try {
    const report = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8'));
    return { report, stderr: run.stderr };
  } catch {
    throw new Error(`no report (exit ${run.status}):\n${run.stderr}`);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const supported = await scenario('1.0.9271', { AERISAR_SAMPLER_CHECKS: '1' });
const { report } = supported;
const { exported, ...printed } = report;
process.stdout.write(`${JSON.stringify(printed, null, 2)}\n`);
assert.deepEqual(report.errors, []);
assert.equal(report.appName, 'discord');
assert.deepEqual(report.preloadsAtStockReady, ['preload.js']);
assert.equal(report.page.status, 'applied');
assert.equal(report.page.hookRemoved, true);
assert.deepEqual(report.page.result, { changed: true, playing: ['1'], patched: true });
assert.ok(report.trayLabels.includes('Aerisar'));
assert.deepEqual(report.host.safeModeReasons, []);
assert.equal(report.host.startup, 'quick-start');
assert.equal(report.settingsFile.DESKTOP_TTI_UPDATE_CHECK_DEADLINE_MS, 5000);
assert.ok(report.processRoles.includes('renderer'));
assert.equal(report.samplingExposed, false);
assert.equal(typeof report.gpu, 'boolean', 'GPU status published');
assert.equal(report.secondLaunchLeftState, true);
assert.doesNotMatch(exported, /REDACTED_KEY|budget exhausted/);
assert.match(exported, /workingSetBytes/);

const { sampler } = report;
for (const mode of ['retained', 'allocated']) {
  assert.equal(sampler[mode].started, 'started', mode);
  assert.equal(sampler[mode].status, 'complete', mode);
  assert.equal(sampler[mode].detached, true, mode);
}
assert.equal(sampler.retained.kind, 'sampled-allocations-still-held');
assert.ok(sampler.retained.bytes > 0);
assert.ok(sampler.allocated.bytes > sampler.retained.bytes * 2, 'collected allocations counted');
for (const [name, reason] of [
  ['externalDetach', 'debugger-detached'],
  ['navigation', 'navigation'],
  ['crash', 'renderer-gone'],
  // Electron reports the debugger detach before the window's own destroyed event.
  ['destroy', 'debugger-detached'],
]) {
  assert.deepEqual(sampler[name], { reason, state: 'idle', attached: false }, name);
}
assert.deepEqual(sampler.foreign, { start: 'unavailable', stillAttached: true });
for (const [phase, start] of [
  ['starting', 'failed'],
  ['stopping', null],
]) {
  assert.deepEqual(
    sampler[`timeout-${phase}`],
    { start, reason: 'command-timeout', boundedMs: true, attached: false },
    phase,
  );
}

const faulted = await scenario('1.0.9271', { AERISAR_FAULT: 'aerisar:ui' });
assert.deepEqual(faulted.report.errors, []);
assert.equal(faulted.report.delegated, true);
assert.deepEqual(faulted.report.preloadsAtStockReady, []);
assert.equal(faulted.report.page.result.patched, false);
assert.ok(!faulted.report.trayLabels.includes('Aerisar'));
assert.equal(faulted.report.windows, 1);
assert.deepEqual(faulted.report.settingsFile, {});
assert.match(faulted.stderr, /disabled for this launch/);

const unsupported = await scenario('9.9.9');
assert.deepEqual(unsupported.report.errors, []);
assert.deepEqual(unsupported.report.preloadsAtStockReady, []);
assert.equal(unsupported.report.page.result.patched, false);
assert.equal(unsupported.report.samplingExposed, false);
assert.deepEqual(unsupported.report.settingsFile, {});
process.stdout.write(
  'Electron integration: supported, sampler, failure-injection and Safe Mode scenarios passed.\n',
);

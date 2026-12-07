import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { boot } from '../../src/main/boot.ts';
import { trackElectron } from '../../src/main/rollback.ts';
import { applyStartupMode, locateHost, QUICK_START_KEY } from '../../src/main/startup.ts';
import {
  aerisarFiles,
  asar,
  bootFixture,
  stockFiles,
  workspace,
} from '../fixtures/electron-fake.ts';

const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8')) as object;

async function installedFixture(t: TestContext, buildInfo: object | null) {
  const root = await workspace(t);
  const resources = path.join(root, 'fixture', 'resources');
  await asar(path.join(resources, 'app.asar'), aerisarFiles);
  await asar(path.join(resources, 'aerisar-stock.asar'), stockFiles);
  if (buildInfo !== null) {
    await fs.writeFile(path.join(resources, 'build_info.json'), JSON.stringify(buildInfo));
  }
  return { root, resources };
}

// Stands for the user's real configuration directory, reached only through the environment.
async function externalState(root: string) {
  const appData = path.join(root, 'external');
  const settings = path.join(appData, 'discord', 'settings.json');
  const marker = path.join(appData, 'Aerisar', 'stable', 'quick-start.owned');
  await fs.mkdir(appData);
  applyStartupMode({ mode: 'quick-start', discordSettingsFile: settings, markerFile: marker });
  return { appData, settings, marker };
}

function uninstall(resources: string, appDataEnv: string, extra: string[] = []) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APPDATA: appDataEnv,
    XDG_CONFIG_HOME: appDataEnv,
    HOME: appDataEnv,
  };
  delete env['DISCORD_USER_DATA_DIR'];
  return spawnSync(
    process.execPath,
    ['scripts/aerisar.mjs', 'uninstall', '--resources', resources, ...extra],
    { env, encoding: 'utf8' },
  );
}

const stable = { releaseChannel: 'stable', version: '1.0.1' };

describe('Fixture isolation for the installer', () => {
  it('never touches host state reached through the environment without --allow-live', async (t) => {
    for (const passExternal of [false, true]) {
      // Each case needs its own installed fixture, or the second uninstall has nothing to do.
      const { root, resources } = await installedFixture(t, stable);
      const external = await externalState(root);
      const before = await fs.readFile(external.settings, 'utf8');
      const run = uninstall(
        resources,
        external.appData,
        passExternal ? ['--app-data', external.appData] : [],
      );
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stderr, /skipped-no-live-authorization/);
      assert.equal(await fs.readFile(external.settings, 'utf8'), before);
      await fs.access(external.marker);
    }
  });

  it('restores Quick Start only inside the fixture it was given', async (t) => {
    const { root, resources } = await installedFixture(t, stable);
    const appData = path.join(root, 'fixture', 'appdata');
    const settings = path.join(appData, 'discord', 'settings.json');
    await fs.mkdir(appData, { recursive: true });
    applyStartupMode({
      mode: 'quick-start',
      discordSettingsFile: settings,
      markerFile: path.join(appData, 'Aerisar', 'stable', 'quick-start.owned'),
    });
    const run = uninstall(resources, path.join(root, 'external'), ['--app-data', appData]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(await readJson(settings), {});
  });

  it('reports a Quick Start restoration that failed', async (t) => {
    const { root, resources } = await installedFixture(t, stable);
    const appData = path.join(root, 'fixture', 'appdata');
    const settings = path.join(appData, 'discord', 'settings.json');
    await fs.mkdir(appData, { recursive: true });
    const marker = path.join(appData, 'Aerisar', 'stable', 'quick-start.owned');
    applyStartupMode({ mode: 'quick-start', discordSettingsFile: settings, markerFile: marker });
    await fs.writeFile(settings, '{broken');
    const run = uninstall(resources, appData, ['--app-data', appData]);
    assert.equal(run.status, 3);
    assert.match(run.stderr, /restore-failed/);
    await fs.access(marker);
  });
});

describe('Quick Start ownership', () => {
  it('restores only under the configuration root it was written for', async (t) => {
    const root = await workspace(t);
    const marker = path.join(root, 'owned');
    const first = path.join(root, 'a', 'discord', 'settings.json');
    const second = path.join(root, 'b', 'discord', 'settings.json');
    await fs.mkdir(path.dirname(first), { recursive: true });
    await fs.mkdir(path.dirname(second), { recursive: true });
    await fs.writeFile(second, JSON.stringify({ [QUICK_START_KEY]: 5000 }));
    const run = (mode: 'standard' | 'quick-start', discordSettingsFile: string) =>
      applyStartupMode({ mode, discordSettingsFile, markerFile: marker });
    run('quick-start', first);
    for (const mode of ['standard', 'quick-start'] as const) {
      assert.equal(run(mode, second), 'restore-failed');
    }
    assert.deepEqual(await readJson(first), { [QUICK_START_KEY]: 5000 });
    assert.deepEqual(await readJson(second), { [QUICK_START_KEY]: 5000 });
    assert.equal(run('standard', first), 'standard');
    assert.deepEqual(await readJson(first), {});
  });

  it('does not assume the Stable channel for an unidentified host', async (t) => {
    const root = await workspace(t);
    for (const info of [null, '{"version":"1.0.1"}', '{"releaseChannel":"weird"}']) {
      if (info !== null) {
        await fs.writeFile(path.join(root, 'build_info.json'), info);
      }
      const host = locateHost({ resourcesDir: root, appData: root, env: {} });
      assert.equal(host, null);
    }
  });
});

async function layout(t: TestContext) {
  const root = await workspace(t);
  const settings = path.join(root, 'discord', 'settings.json');
  const marker = path.join(root, 'state', 'owned');
  await fs.mkdir(path.dirname(settings), { recursive: true });
  await fs.mkdir(path.dirname(marker), { recursive: true });
  return { root, settings, marker };
}

describe('Quick Start path hardening', () => {
  it('refuses a marker that points at anything but a Discord settings file', async (t) => {
    const { root, settings, marker } = await layout(t);
    const victim = path.join(root, 'other', 'settings.json');
    await fs.mkdir(path.dirname(victim), { recursive: true });
    await fs.writeFile(victim, JSON.stringify({ [QUICK_START_KEY]: 5000 }));
    await fs.writeFile(marker, JSON.stringify({ target: victim }));
    applyStartupMode({ mode: 'standard', discordSettingsFile: settings, markerFile: marker });
    assert.deepEqual(await readJson(victim), { [QUICK_START_KEY]: 5000 });
  });

  it('does not write through links at the settings, marker or staging paths', async (t) => {
    const { root, settings, marker } = await layout(t);
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    // Directory junctions need no privilege on Windows.
    const link = (target: string) => fs.symlink(outside, target, 'junction');
    for (const planted of [`${settings}.aerisar-tmp`, marker, settings]) {
      await fs.rm(planted, { recursive: true, force: true });
      await link(planted);
      applyStartupMode({ mode: 'quick-start', discordSettingsFile: settings, markerFile: marker });
      assert.deepEqual(await fs.readdir(outside), [], planted);
      await fs.rm(planted, { recursive: true, force: true });
      await fs.rm(marker, { recursive: true, force: true });
      await fs.rm(settings, { recursive: true, force: true });
    }
    await fs.rm(path.dirname(settings), { recursive: true });
    await link(path.dirname(settings));
    applyStartupMode({ mode: 'quick-start', discordSettingsFile: settings, markerFile: marker });
    assert.deepEqual(await fs.readdir(outside), []);
  });
});

describe('Quick Start configuration root', () => {
  it('refuses a link at any ancestor of the settings or marker path', async (t) => {
    const root = await workspace(t);
    const real = path.join(root, 'real');
    await fs.mkdir(path.join(real, 'config'), { recursive: true });
    await fs.symlink(real, path.join(root, 'linked'), 'junction');
    const through = path.join(root, 'linked', 'config');
    for (const [settingsRoot, markerRoot] of [
      [through, root],
      [root, through],
    ] as const) {
      const outcome = applyStartupMode({
        mode: 'quick-start',
        discordSettingsFile: path.join(settingsRoot, 'discord', 'settings.json'),
        markerFile: path.join(markerRoot, 'state', 'owned'),
      });
      assert.equal(outcome, 'unsafe-path');
    }
    assert.deepEqual(await fs.readdir(path.join(real, 'config')), []);
  });

  it('never creates a configuration root that does not exist', async (t) => {
    const root = await workspace(t);
    const outcome = applyStartupMode({
      mode: 'quick-start',
      discordSettingsFile: path.join(root, 'absent', 'discord', 'settings.json'),
      markerFile: path.join(root, 'state', 'owned'),
    });
    assert.equal(outcome, 'unsafe-path');
    assert.deepEqual(await fs.readdir(root), []);
  });
});

describe('Startup failure containment', () => {
  it('registers the preload before callbacks stock adds to the same pending ready', async (t) => {
    const order: string[] = [];
    const { promise: pending, resolve: ready } = Promise.withResolvers<void>();
    await bootFixture(t, {
      stock: true,
      config: {
        schemaVersion: 1,
        allowExperimental: true,
        tweakOverrides: { 'OPT-001': 'enabled' },
      },
      whenReady: () => pending,
      order,
      onLoadEntry: () => void pending.then(() => order.push('stock')),
    });
    ready();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ['preload', 'stock']);
  });

  it('continues the remaining cleanup when one undo step throws', async (t) => {
    const run = await bootFixture(t, {
      stock: true,
      failOn: 'app.on:second-instance',
      failRemove: 'browser-window-created',
    });
    assert.equal(run.ok, true);
    assert.deepEqual(run.loaded, ['bundle.js']);
    assert.deepEqual([...run.handlers.keys()], []);
    assert.deepEqual(
      run.appListeners.map(([name]) => name),
      ['browser-window-created'],
    );
  });

  it('delegates to stock when Aerisar cannot even start tracking', async (t) => {
    const run = await bootFixture(t, { stock: true, brokenMenu: true });
    assert.equal(run.ok, true);
    assert.deepEqual(run.loaded, ['bundle.js']);
  });

  it('exports a boot entry and tracker', () => {
    assert.equal(typeof boot, 'function');
    assert.equal(typeof trackElectron, 'function');
  });
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createPackageFromStreams, type AsarFileStream } from '@electron/asar';
import { findRunningDiscord } from '../../src/compatibility/running-host.ts';
import { boot } from '../../src/main/boot.ts';
import type { ElectronApi, IpcEventLike, MenuTemplateItem } from '../../src/main/electron-api.ts';
import { applyStartupMode, QUICK_START_KEY } from '../../src/main/startup.ts';
import { UI_CHANNEL } from '../../src/main/ui.ts';

async function asar(file: string, files: Record<string, string>): Promise<void> {
  const streams: AsarFileStream[] = Object.entries(files).map(([name, text]) => ({
    type: 'file',
    path: name,
    unpacked: false,
    stat: { mode: 0o644, size: Buffer.byteLength(text) },
    streamGenerator: () => Readable.from(Buffer.from(text)),
  }));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await createPackageFromStreams(file, streams);
}

const stockFiles = {
  'package.json': '{"name":"discord","main":"bundle.js"}',
  'bundle.js': '',
};
const manifest = JSON.stringify({
  schemaVersion: 1,
  name: 'aerisar',
  version: '0.1.0',
  channel: 'dev',
  commitSha: 'fixture-uncommitted',
  license: 'AGPL-3.0-only',
  supportedPlatforms: ['win32'],
  supportedDiscordHosts: ['1.0.1'],
  supportedElectronRange: '>=33.0.0',
  artifacts: [],
});
const aerisarFiles = {
  'package.json': '{"name":"aerisar-runtime","main":"index.js","license":"AGPL-3.0-only"}',
  'index.js': '',
  'aerisar-manifest.json': manifest,
};

async function workspace(t: TestContext): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-main-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const originalBuild = (template: MenuTemplateItem[]) => template;

function drop(list: [string, unknown][], name: string, listener: unknown): void {
  const index = list.findIndex(([n, l]) => n === name && l === listener);
  if (index !== -1) {
    list.splice(index, 1);
  }
}

function fakeElectron(appData: string, failOn?: string) {
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const windows: Record<string, unknown>[] = [];
  const log: string[] = [];
  const preloads: string[] = [];
  const appListeners: [string, unknown][] = [];
  const webRequest = { onBeforeRequest: () => log.push('webRequest') };
  const originalWebRequest = webRequest.onBeforeRequest;
  const fault = (point: string) => {
    if (point === failOn) {
      throw new Error(`injected ${point}`);
    }
  };
  class FakeWindow {
    readonly webContents = {
      id: 7,
      getURL: () => '',
      on: () => undefined,
      once: () => undefined,
    };
    constructor(options: Record<string, unknown>) {
      windows.push(options);
    }
    isDestroyed = () => false;
    isFocused = () => true;
    isVisible = () => true;
    focus = () => undefined;
    show = () => undefined;
    getBounds = () => ({ x: 0, y: 0, width: 1, height: 1 });
    loadFile = () => Promise.resolve();
    on = () => undefined;
  }
  const defaultSession = {
    webRequest,
    registerPreloadScript: (script: { filePath: string }) => {
      preloads.push(path.basename(script.filePath));
      return 'id';
    },
  };
  const electron: ElectronApi = {
    app: {
      getPath: () => appData,
      setName: (name) => log.push(`name:${name}`),
      setAppPath: (value) => log.push(`appPath:${path.basename(value)}`),
      whenReady: () => Promise.resolve(),
      on: (name, listener) => {
        fault(`app.on:${name}`);
        appListeners.push([name, listener]);
      },
      removeListener: (name, listener) => drop(appListeners, name, listener),
      relaunch: () => undefined,
      quit: () => log.push('quit'),
    },
    BrowserWindow: FakeWindow,
    Menu: { buildFromTemplate: originalBuild },
    ipcMain: {
      on: (channel, listener) => {
        fault(`ipcMain.on:${channel}`);
        handlers.set(channel, listener);
      },
      handle: (channel, listener) => {
        fault(`ipcMain.handle:${channel}`);
        handlers.set(channel, listener);
      },
      removeListener: (channel) => handlers.delete(channel),
      removeHandler: (channel) => handlers.delete(channel),
    },
    session: { defaultSession },
    dialog: { showErrorBox: (title) => log.push(`error:${title}`) },
  };
  const untouched = () =>
    electron.Menu.buildFromTemplate === originalBuild &&
    webRequest.onBeforeRequest === originalWebRequest;
  return { electron, handlers, windows, log, preloads, appListeners, untouched };
}

async function bootFixture(
  t: TestContext,
  options: {
    stock: boolean;
    host?: string;
    config?: object;
    crashState?: object;
    failOn?: string;
    preReady?: boolean;
  },
) {
  const root = await workspace(t);
  const resources = path.join(root, 'app-1.0.9', 'resources');
  const archiveRoot = path.join(resources, 'app.asar');
  // A directory stands in for Electron's virtual view of Aerisar's own archive.
  await fs.mkdir(archiveRoot, { recursive: true });
  await fs.writeFile(path.join(archiveRoot, 'aerisar-manifest.json'), manifest);
  await fs.writeFile(
    path.join(resources, 'build_info.json'),
    JSON.stringify({ releaseChannel: 'stable', version: options.host ?? '1.0.1' }),
  );
  if (options.stock) {
    await asar(path.join(resources, 'aerisar-stock.asar'), stockFiles);
  }
  const stateDir = path.join(root, 'appdata', 'Aerisar', 'stable');
  await fs.mkdir(stateDir, { recursive: true });
  if (options.config !== undefined) {
    await fs.writeFile(path.join(stateDir, 'config.json'), JSON.stringify(options.config));
  }
  if (options.crashState !== undefined) {
    await fs.writeFile(path.join(stateDir, 'crash-state.json'), JSON.stringify(options.crashState));
  }
  const fake = fakeElectron(path.join(root, 'appdata'), options.failOn);
  if (options.preReady === true) {
    // Electron throws from this getter until the app is ready.
    Object.defineProperty(fake.electron, 'screen', {
      enumerable: true,
      get: () => {
        throw new Error('screen used before ready');
      },
    });
  }
  const loaded: string[] = [];
  const ok = boot({
    electron: fake.electron,
    archiveRoot,
    argv: ['discord', '--aerisar-settings'],
    env: {},
    platform: 'win32',
    electronVersion: '44.9.3',
    loadEntry: (entry) => loaded.push(path.basename(entry)),
    setMainModuleFilename: () => undefined,
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { ...fake, ok, loaded, root, archiveRoot, stateDir };
}

describe('Main process runtime on isolated fixtures', () => {
  it('delegates to the preserved stock archive with stock identity', async (t) => {
    const run = await bootFixture(t, { stock: true });
    assert.equal(run.ok, true);
    assert.deepEqual(run.loaded, ['bundle.js']);
    assert.deepEqual(run.log, ['name:discord', 'appPath:aerisar-stock.asar']);
  });

  it('does not touch Electron modules that are unavailable before ready', async (t) => {
    const run = await bootFixture(t, { stock: true, preReady: true });
    assert.equal(run.windows.length, 1);
    assert.ok(run.handlers.has(UI_CHANNEL));
  });

  it('reports and quits instead of hanging when no stock archive exists', async (t) => {
    const run = await bootFixture(t, { stock: false });
    assert.equal(run.ok, false);
    assert.deepEqual(run.loaded, []);
    assert.deepEqual(run.log, ['error:Aerisar could not start Discord', 'quit']);
  });

  it('forces Safe Mode on an unlisted host and still delegates', async (t) => {
    const run = await bootFixture(t, { stock: true, host: '9.9.9' });
    assert.equal(run.ok, true);
    const snapshot = invoke(run, 'snapshot') as { host: { safeModeReasons: string[] } };
    assert.match(snapshot.host.safeModeReasons.join(), /not in the supported list/);
  });

  it('registers the renderer preload only when OPT-001 is opted into', async (t) => {
    const ask = (run: Awaited<ReturnType<typeof bootFixture>>, url: string): unknown => {
      const event: IpcEventLike = {
        sender: { id: 1, getURL: () => url },
        senderFrame: { url },
      };
      run.handlers.get('aerisar:boot')?.(event);
      return event.returnValue;
    };
    const stock = await bootFixture(t, { stock: true });
    assert.deepEqual(ask(stock, 'https://discord.com/app'), { opt001: false });
    assert.deepEqual(stock.preloads, []);

    const opted = await bootFixture(t, {
      stock: true,
      config: {
        schemaVersion: 1,
        allowExperimental: true,
        tweakOverrides: { 'OPT-001': 'enabled' },
      },
    });
    assert.deepEqual(opted.preloads, ['preload.js']);
    assert.deepEqual(ask(opted, 'https://discord.com/app'), { opt001: true });
    assert.equal(ask(opted, 'https://example.test/'), null);
  });

  it('offers an explicit way out of latched crash-loop Safe Mode', async (t) => {
    const now = Date.now();
    const run = await bootFixture(t, {
      stock: true,
      crashState: {
        schemaVersion: 1,
        recentIncompleteBootTimestampsMs: [],
        bootInProgressSinceMs: null,
        safeModeLatched: true,
        safeModeReason: 'Entered Safe Mode after 3 startups',
        safeModeEnteredAtMs: now,
        lastHealthyBootAtMs: null,
        consecutiveHealthySafeBoots: 0,
      },
    });
    await invoke(run, 'clear-crash-loop');
    const state = JSON.parse(
      await fs.readFile(path.join(run.stateDir, 'crash-state.json'), 'utf8'),
    ) as { safeModeLatched: boolean };
    assert.equal(state.safeModeLatched, false);
  });

  it('serves settings IPC only to its own local page and validates values', async (t) => {
    const run = await bootFixture(t, { stock: true });
    assert.equal(run.windows.length, 1);
    assert.equal('title' in (run.windows[0] ?? {}), false);
    const handler = run.handlers.get(UI_CHANNEL);
    assert.ok(handler);
    const url = pathToFileURL(path.join(run.archiveRoot, 'settings.html')).href;
    for (const event of [
      { sender: { id: 8, getURL: () => url }, senderFrame: { url } },
      { sender: { id: 7, getURL: () => url }, senderFrame: { url: 'https://discord.com/app' } },
      { sender: { id: 7, getURL: () => url }, senderFrame: { url, parent: {} } },
    ]) {
      assert.throws(() => handler(event, 'snapshot'), /Unauthorized/);
    }
    assert.throws(() => invoke(run, 'select', 'ram-altman'), /Rejected/);
    assert.throws(() => invoke(run, 'startup', '__proto__'), /Rejected/);
    assert.throws(() => invoke(run, 'eval', 'x'), /Unknown/);
    invoke(run, 'select', 'balanced');
    const applied = invoke(run, 'apply') as {
      settings: { committed: { selectedPreset: string } };
    };
    assert.equal(applied.settings.committed.selectedPreset, 'balanced');
  });

  it('adds one tray entry to the Discord tray menu only, without mutating input', async (t) => {
    const run = await bootFixture(t, { stock: true });
    const build = (template: MenuTemplateItem[]) =>
      run.electron.Menu.buildFromTemplate(template) as MenuTemplateItem[];
    const tray: MenuTemplateItem[] = [
      { label: 'Discord', enabled: false },
      { type: 'separator' },
      { role: 'quit' },
    ];
    const built = build(tray);
    assert.equal(built.filter((item) => item.id === 'aerisar').length, 1);
    assert.equal(build(built).filter((item) => item.id === 'aerisar').length, 1);
    assert.equal(tray.length, 3);
    for (const other of [
      [{ label: 'Edit' }],
      [{ label: 'File' }, { type: 'separator' }, { role: 'quit' }],
    ]) {
      assert.equal(build(other), other);
    }
  });

  it('sets and removes only the Quick Start key it owns', async (t) => {
    const root = await workspace(t);
    const settings = path.join(root, 'discord', 'settings.json');
    const marker = path.join(root, 'state', 'owned');
    const run = (mode: 'standard' | 'quick-start' | 'skip-updater') =>
      applyStartupMode({ mode, discordSettingsFile: settings, markerFile: marker });
    const read = async () => JSON.parse(await fs.readFile(settings, 'utf8')) as object;

    assert.equal(run('skip-updater'), 'skip-updater-blocked');
    assert.equal(run('quick-start'), 'quick-start');
    assert.deepEqual(await read(), { [QUICK_START_KEY]: 5000 });
    assert.equal(run('standard'), 'standard');
    assert.deepEqual(await read(), {});

    await fs.writeFile(settings, JSON.stringify({ [QUICK_START_KEY]: 1 }));
    assert.equal(run('quick-start'), 'user-managed');
    await fs.writeFile(settings, '{broken');
    assert.equal(run('quick-start'), 'settings-unreadable');
    assert.equal(await fs.readFile(settings, 'utf8'), '{broken');
  });

  it('never writes into a newer host version on quit, healthy or in Safe Mode', async (t) => {
    for (const host of ['1.0.1', '9.9.9']) {
      const run = await bootFixture(t, { stock: true, host });
      const next = path.join(run.root, 'app-1.0.10', 'resources');
      await asar(path.join(next, 'app.asar'), stockFiles);
      await fs.writeFile(path.join(run.archiveRoot, 'package.json'), aerisarFiles['package.json']);
      const before = await fs.readFile(path.join(next, 'app.asar'));
      for (const [name, listener] of run.appListeners) {
        if (name === 'before-quit') {
          (listener as () => void)();
        }
      }
      assert.deepEqual(await fs.readdir(next), ['app.asar']);
      assert.deepEqual(await fs.readFile(path.join(next, 'app.asar')), before);
    }
  });

  it('undoes every registration when initialization fails part way', async (t) => {
    const config = {
      schemaVersion: 1,
      allowExperimental: true,
      startupMode: 'quick-start',
      tweakOverrides: { 'OPT-001': 'enabled' },
    };
    for (const failOn of [
      'ipcMain.on:aerisar:patch-status',
      'app.on:browser-window-created',
      `ipcMain.handle:${UI_CHANNEL}`,
      'app.on:second-instance',
    ]) {
      const run = await bootFixture(t, { stock: true, config, failOn });
      assert.equal(run.ok, true, failOn);
      assert.deepEqual(run.loaded, ['bundle.js'], failOn);
      assert.deepEqual([...run.handlers.keys()], [], failOn);
      assert.deepEqual(run.appListeners, [], failOn);
      assert.deepEqual(run.preloads, [], failOn);
      assert.ok(run.untouched(), failOn);
      await assert.rejects(
        fs.readFile(path.join(run.root, 'appdata', 'discord', 'settings.json')),
        failOn,
      );
    }
  });

  it('leaves webRequest alone and reports privacy filtering as unavailable', async (t) => {
    const run = await bootFixture(t, {
      stock: true,
      config: { schemaVersion: 1, privacyMode: 'enhanced' },
    });
    assert.equal(run.log.includes('webRequest'), false);
    const snapshot = invoke(run, 'snapshot') as { host: { privacy: string } };
    assert.equal(snapshot.host.privacy, 'unavailable');
  });

  it('answers renderer IPC only for the Discord top frame', async (t) => {
    const run = await bootFixture(t, { stock: true });
    const url = 'https://discord.com/app';
    for (const senderFrame of [{ url: 'https://example.test/' }, { url, parent: {} }, null]) {
      const event: IpcEventLike = { sender: { id: 1, getURL: () => url }, senderFrame };
      run.handlers.get('aerisar:boot')?.(event);
      assert.equal(event.returnValue, null);
    }
  });

  it('keeps a Quick Start value the user changed after Aerisar set it', async (t) => {
    const root = await workspace(t);
    const settings = path.join(root, 'discord', 'settings.json');
    const marker = path.join(root, 'state', 'owned');
    const run = (mode: 'standard' | 'quick-start') =>
      applyStartupMode({ mode, discordSettingsFile: settings, markerFile: marker });
    run('quick-start');
    await fs.writeFile(settings, JSON.stringify({ [QUICK_START_KEY]: 12 }));
    assert.equal(run('quick-start'), 'user-managed');
    assert.equal(run('standard'), 'standard');
    assert.deepEqual(JSON.parse(await fs.readFile(settings, 'utf8')), { [QUICK_START_KEY]: 12 });
  });

  it('removes its Quick Start key when the installer uninstalls', async (t) => {
    const root = await workspace(t);
    const resources = path.join(root, 'resources');
    await asar(path.join(resources, 'app.asar'), aerisarFiles);
    await asar(path.join(resources, 'aerisar-stock.asar'), stockFiles);
    // The directory each platform resolves to under the environment set below.
    const appData =
      process.platform === 'darwin'
        ? path.join(root, 'Library', 'Application Support')
        : path.join(root, 'appdata');
    const settings = path.join(appData, 'discord', 'settings.json');
    applyStartupMode({
      mode: 'quick-start',
      discordSettingsFile: settings,
      markerFile: path.join(appData, 'Aerisar', 'stable', 'quick-start.owned'),
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      APPDATA: appData,
      XDG_CONFIG_HOME: appData,
      HOME: root,
    };
    delete env['DISCORD_USER_DATA_DIR'];
    execFileSync(process.execPath, ['scripts/aerisar.mjs', 'uninstall', '--resources', resources], {
      env,
      stdio: 'pipe',
    });
    assert.deepEqual(JSON.parse(await fs.readFile(settings, 'utf8')), {});
  });

  it('refuses installer mutations while Discord is running or cannot be checked', () => {
    assert.deepEqual(
      findRunningDiscord(() => '"Discord.exe","1","Console"\r\n'),
      ['Discord.exe'],
    );
    assert.deepEqual(
      findRunningDiscord(() => '"DiscordCanary.exe","2"\r\n'),
      ['DiscordCanary.exe'],
    );
    assert.deepEqual(
      findRunningDiscord(() => '"explorer.exe","3"\r\n'),
      [],
    );
    assert.throws(() =>
      findRunningDiscord(() => {
        throw new Error('no process list');
      }),
    );
  });
});

function invoke(
  run: { handlers: ReturnType<typeof fakeElectron>['handlers']; archiveRoot: string },
  action: string,
  value?: unknown,
): unknown {
  const url = pathToFileURL(path.join(run.archiveRoot, 'settings.html')).href;
  const handler = run.handlers.get(UI_CHANNEL);
  assert.ok(handler);
  return handler(
    { sender: { id: 7, getURL: () => url }, senderFrame: { url: `${url}?view=full` } },
    action,
    value,
  );
}

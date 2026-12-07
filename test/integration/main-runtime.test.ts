import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createPackageFromStreams, type AsarFileStream } from '@electron/asar';
import { classifyAsarFileSync } from '../../src/compatibility/topology.ts';
import { boot } from '../../src/main/boot.ts';
import type {
  BeforeRequestListener,
  ElectronApi,
  IpcEventLike,
  MenuTemplateItem,
  WebRequestLike,
} from '../../src/main/electron-api.ts';
import { persistToNewerHost } from '../../src/main/persist.ts';
import { installTelemetryFilter, isBlockedTelemetryUrl } from '../../src/main/privacy.ts';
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
const wrapperFiles = {
  'package.json': '{"name":"discord","main":"index.js"}',
  'index.js': 'require("C:\\\\Vencord\\\\dist\\\\patcher.js")',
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

function fakeElectron(appData: string) {
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const windows: Record<string, unknown>[] = [];
  const log: string[] = [];
  const preloads: string[] = [];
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
  const electron: ElectronApi = {
    app: {
      getPath: () => appData,
      setName: (name) => log.push(`name:${name}`),
      setAppPath: (value) => log.push(`appPath:${path.basename(value)}`),
      whenReady: () => Promise.resolve(),
      on: () => undefined,
      relaunch: () => undefined,
      quit: () => log.push('quit'),
    },
    BrowserWindow: FakeWindow,
    Menu: { buildFromTemplate: (template) => template },
    ipcMain: {
      on: (channel, listener) => handlers.set(channel, listener),
      handle: (channel, listener) => handlers.set(channel, listener),
    },
    session: {
      defaultSession: {
        webRequest: { onBeforeRequest: () => undefined },
        registerPreloadScript: (script) => {
          preloads.push(path.basename(script.filePath));
          return 'id';
        },
      },
    },
    dialog: { showErrorBox: (title) => log.push(`error:${title}`) },
  };
  return { electron, handlers, windows, log, preloads };
}

async function bootFixture(
  t: TestContext,
  options: { stock: boolean; host?: string; config?: object; crashState?: object },
) {
  const root = await workspace(t);
  const resources = path.join(root, 'resources');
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
  const fake = fakeElectron(path.join(root, 'appdata'));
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
  return { ...fake, ok, loaded, archiveRoot, stateDir };
}

describe('Main process runtime on isolated fixtures', () => {
  it('delegates to the preserved stock archive with stock identity', async (t) => {
    const run = await bootFixture(t, { stock: true });
    assert.equal(run.ok, true);
    assert.deepEqual(run.loaded, ['bundle.js']);
    assert.deepEqual(run.log, ['name:discord', 'appPath:aerisar-stock.asar']);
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
      const event: IpcEventLike = { sender: { id: 1, getURL: () => url } };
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

  it('adds one tray entry to the quit-terminated menu only', async (t) => {
    const run = await bootFixture(t, { stock: true });
    const tray: MenuTemplateItem[] = [{ label: 'x' }, { type: 'separator' }, { role: 'quit' }];
    run.electron.Menu.buildFromTemplate(tray);
    run.electron.Menu.buildFromTemplate(tray);
    assert.equal(tray.filter((item) => item.id === 'aerisar').length, 1);
    const other: MenuTemplateItem[] = [{ label: 'Edit' }];
    run.electron.Menu.buildFromTemplate(other);
    assert.equal(other.length, 1);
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

  it('cancels only analytics uploads and composes the core listener', () => {
    let registered: { urls: readonly string[]; listener: BeforeRequestListener } | undefined;
    const webRequest: WebRequestLike = {
      onBeforeRequest: (filter, listener) => {
        assert.ok(typeof filter !== 'function' && filter?.urls && listener);
        registered = { urls: filter.urls, listener };
      },
    };
    installTelemetryFilter(webRequest);
    webRequest.onBeforeRequest({ urls: ['https://example.test/*'] }, (_details, callback) =>
      callback({ redirectURL: 'core' }),
    );
    const ask = (url: string) => {
      let response: object = {};
      registered?.listener({ url }, (value) => {
        response = value;
      });
      return response;
    };
    assert.deepEqual(ask('https://discord.com/api/v9/science'), { cancel: true });
    assert.deepEqual(ask('https://example.test/a'), { redirectURL: 'core' });
    assert.deepEqual(ask('https://discord.com/api/v9/channels/1/messages'), {});
    assert.ok(registered?.urls.includes('https://example.test/*'));
    assert.equal(isBlockedTelemetryUrl('https://discord.com.evil.test/api/v9/science'), false);
    assert.equal(isBlockedTelemetryUrl('https://discord.com/api/v9/sciences'), false);
  });

  it('persists into a newer host for standalone and Vencord layouts, refusing others', async (t) => {
    for (const layout of ['standalone', 'vencord', 'unknown'] as const) {
      const root = await workspace(t);
      const current = path.join(root, 'app-1.0.9', 'resources');
      const next = path.join(root, 'app-1.0.10', 'resources');
      const self = path.join(current, 'app.asar');
      await asar(self, aerisarFiles);
      if (layout === 'standalone') {
        await asar(path.join(next, 'app.asar'), stockFiles);
      } else if (layout === 'vencord') {
        await asar(path.join(next, 'app.asar'), wrapperFiles);
        await asar(path.join(next, '_app.asar'), stockFiles);
      } else {
        await asar(path.join(next, 'app.asar'), { 'package.json': '{"name":"other"}' });
      }
      const result = persistToNewerHost({ resourcesDir: current, selfAsarPath: self });
      if (layout === 'unknown') {
        assert.equal(result.action, 'refused');
        continue;
      }
      assert.equal(result.action, 'persisted', result.reason);
      const target = layout === 'vencord' ? '_app.asar' : 'app.asar';
      assert.equal(classifyAsarFileSync(path.join(next, target)).kind, 'aerisar');
      assert.equal(classifyAsarFileSync(path.join(next, 'aerisar-stock.asar')).kind, 'stock');
      assert.equal(
        persistToNewerHost({ resourcesDir: current, selfAsarPath: self }).action,
        'none',
      );
    }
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

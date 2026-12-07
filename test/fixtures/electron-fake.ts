import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { TestContext } from 'node:test';
import { createPackageFromStreams, type AsarFileStream } from '@electron/asar';
import { boot } from '../../src/main/boot.ts';
import type { ElectronApi, IpcEventLike, MenuTemplateItem } from '../../src/main/electron-api.ts';

export interface FakeOptions {
  readonly failOn?: string;
  readonly failRemove?: string;
  readonly whenReady?: () => Promise<unknown>;
  readonly order?: string[];
  readonly gpuStatus?: () => Record<string, string>;
  /** What the single-instance lock answers; a second launch gets false. */
  readonly primaryInstance?: boolean;
}

export async function asar(file: string, files: Record<string, string>): Promise<void> {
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

export const stockFiles = {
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
export const aerisarFiles = {
  'package.json': '{"name":"aerisar-runtime","main":"index.js","license":"AGPL-3.0-only"}',
  'index.js': '',
  'aerisar-manifest.json': manifest,
};

export async function workspace(t: TestContext): Promise<string> {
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

export function fakeElectron(appData: string, options: FakeOptions = {}) {
  const { failOn } = options;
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
  const lock = () => options.primaryInstance ?? true;
  class FakeWindow {
    readonly webContents = {
      id: 7,
      getURL: () => '',
      on: () => undefined,
      once: () => undefined,
    };
    constructor(settings: Record<string, unknown>) {
      windows.push(settings);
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
    registerPreloadScript: (preload: { filePath: string }) => {
      preloads.push(path.basename(preload.filePath));
      options.order?.push('preload');
      return 'id';
    },
  };
  const electron: ElectronApi = {
    app: {
      getPath: () => appData,
      setName: (name) => log.push(`name:${name}`),
      setAppPath: (value) => log.push(`appPath:${path.basename(value)}`),
      whenReady: options.whenReady ?? (() => Promise.resolve()),
      on: (name, listener) => {
        fault(`app.on:${name}`);
        appListeners.push([name, listener]);
      },
      removeListener: (name, listener) => {
        if (name === options.failRemove) {
          throw new Error(`injected remove ${name}`);
        }
        drop(appListeners, name, listener);
      },
      relaunch: () => undefined,
      requestSingleInstanceLock: lock,
      ...(options.gpuStatus === undefined ? {} : { getGPUFeatureStatus: options.gpuStatus }),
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
    electron.app.requestSingleInstanceLock === lock &&
    webRequest.onBeforeRequest === originalWebRequest;
  return { electron, handlers, windows, log, preloads, appListeners, untouched };
}

export async function bootFixture(
  t: TestContext,
  options: {
    stock: boolean;
    host?: string;
    config?: object;
    crashState?: object;
    preReady?: boolean;
    brokenMenu?: boolean;
    onLoadEntry?: (electron: ElectronApi) => void;
  } & FakeOptions,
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
  const fake = fakeElectron(path.join(root, 'appdata'), options);
  if (options.brokenMenu === true) {
    Object.defineProperty(fake.electron, 'Menu', {
      get: () => {
        throw new Error('Menu unavailable');
      },
    });
  }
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
    loadEntry: (entry) => {
      loaded.push(path.basename(entry));
      options.onLoadEntry?.(fake.electron);
    },
    setMainModuleFilename: () => undefined,
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { ...fake, ok, loaded, root, archiveRoot, stateDir };
}

export type FakeElectron = ReturnType<typeof fakeElectron>;

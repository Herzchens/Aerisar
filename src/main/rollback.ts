// Records every hook Aerisar installs on Electron so a partial initialization can be undone.
// Disposal must happen synchronously, before `ready` fires.
import type { ElectronApi } from './electron-api.ts';

export function trackElectron(real: ElectronApi): { electron: ElectronApi; dispose: () => void } {
  const undo: (() => void)[] = [];
  let disposed = false;
  const build = real.Menu.buildFromTemplate;
  // Electron's exports are lazy getters and some throw before `ready`: never enumerate them.
  const electron: ElectronApi = {
    get BrowserWindow() {
      return real.BrowserWindow;
    },
    get session() {
      return real.session;
    },
    get screen() {
      return real.screen;
    },
    get dialog() {
      return real.dialog;
    },
    app: {
      getPath: (name) => real.app.getPath(name),
      setName: (name) => real.app.setName(name),
      relaunch: () => real.app.relaunch(),
      quit: () => real.app.quit(),
      ...(real.app.getAppMetrics === undefined
        ? {}
        : { getAppMetrics: () => real.app.getAppMetrics?.() ?? [] }),
      ...(real.app.getGPUFeatureStatus === undefined
        ? {}
        : { getGPUFeatureStatus: () => real.app.getGPUFeatureStatus?.() ?? {} }),
      // Continuations registered before a disposal must never run.
      whenReady: () =>
        real.app.whenReady().then((value) => (disposed ? new Promise(() => {}) : value)),
      on: (event, listener) => {
        real.app.on(event, listener);
        undo.push(() => real.app.removeListener(event, listener));
      },
      removeListener: (event, listener) => real.app.removeListener(event, listener),
    },
    ipcMain: {
      on: (channel, listener) => {
        real.ipcMain.on(channel, listener);
        undo.push(() => real.ipcMain.removeListener(channel, listener));
      },
      handle: (channel, listener) => {
        real.ipcMain.handle(channel, listener);
        undo.push(() => real.ipcMain.removeHandler(channel));
      },
      removeListener: (channel, listener) => real.ipcMain.removeListener(channel, listener),
      removeHandler: (channel) => real.ipcMain.removeHandler(channel),
    },
    get Menu() {
      return real.Menu;
    },
  };
  return {
    electron,
    dispose: () => {
      disposed = true;
      real.Menu.buildFromTemplate = build;
      for (const step of undo.toReversed()) {
        step();
      }
    },
  };
}

// Records every hook Aerisar installs on Electron so a partial initialization can be undone.
// Disposal must happen synchronously, before `ready` fires.
import type { ElectronApi } from './electron-api.ts';

export function trackElectron(real: ElectronApi): { electron: ElectronApi; dispose: () => void } {
  const undo: (() => void)[] = [];
  let disposed = false;
  const build = real.Menu.buildFromTemplate;
  const lock = real.app.requestSingleInstanceLock;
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
      get requestSingleInstanceLock() {
        return real.app.requestSingleInstanceLock;
      },
      set requestSingleInstanceLock(replacement) {
        real.app.requestSingleInstanceLock = replacement;
      },
      ...(real.app.getAppMetrics === undefined
        ? {}
        : { getAppMetrics: () => real.app.getAppMetrics?.() ?? [] }),
      ...(real.app.getGPUFeatureStatus === undefined
        ? {}
        : { getGPUFeatureStatus: () => real.app.getGPUFeatureStatus?.() ?? {} }),
      // Guards the callback in place: an extra promise step would let callbacks stock adds
      // to the same pending `ready` run first. Callbacks never run after a disposal.
      whenReady: () => ({
        // oxlint-disable-next-line unicorn/no-thenable -- a promise here would reorder callbacks
        then: (onReady) =>
          real.app.whenReady().then((value) => (disposed ? undefined : onReady(value))),
      }),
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
      const failures: unknown[] = [];
      for (const step of [
        () => Object.assign(real.Menu, { buildFromTemplate: build }),
        () =>
          lock === undefined
            ? undefined
            : Object.assign(real.app, { requestSingleInstanceLock: lock }),
        ...undo.toReversed(),
      ]) {
        try {
          step();
        } catch (cause: unknown) {
          failures.push(cause);
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, `${failures.length} hook(s) could not be removed`);
      }
    },
  };
}

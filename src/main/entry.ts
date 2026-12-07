// app.asar entry point (index.js). Runs as Electron's main module, or is required by
// Vencord's wrapper when installed as _app.asar, so it must not depend on require.main.
import { boot } from './boot.ts';
import type { ElectronApi } from './electron-api.ts';

const platform = process.platform;

boot({
  electron: require('electron') as ElectronApi,
  archiveRoot: __dirname,
  argv: process.argv,
  env: process.env,
  platform: platform === 'linux' || platform === 'darwin' ? platform : 'win32',
  electronVersion: process.versions['electron'] ?? null,
  setMainModuleFilename: (filename) => {
    if (require.main !== undefined) {
      require.main.filename = filename;
    }
  },
  loadEntry: (entry) => require(entry) as unknown,
});

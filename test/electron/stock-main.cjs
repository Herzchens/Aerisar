// Stand-in for the stock bootstrap. It serves a local page as https://discord.com/app
// through protocol.handle, drives the checks and writes a report. Nothing leaves the machine.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, Menu, session } = require('electron');

const root = process.env.AERISAR_FIXTURE_ROOT;
const report = { delegated: true, appName: app.getName(), errors: [] };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(probe, label) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await probe();
    if (value) return value;
    await wait(100);
  }
  throw new Error(`timed out: ${label}`);
}

app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  try {
    report.preloadsAtStockReady = session.defaultSession
      .getPreloadScripts()
      .map((script) => path.basename(script.filePath));
    session.defaultSession.protocol.handle('https', (request) => {
      const url = new URL(request.url);
      const script = url.pathname === '/assets/web.js';
      return new Response(
        fs.readFileSync(path.join(root, script ? 'web.js' : 'page.html'), 'utf8'),
        {
          headers: {
            'content-type': script ? 'text/javascript' : 'text/html',
            'content-security-policy': "script-src 'self' 'unsafe-eval'",
          },
        },
      );
    });

    const main = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    await main.loadURL('https://discord.com/app');
    report.page = await main.webContents.executeJavaScript(`({
      status: globalThis.aerisarStatus?.opt001 ?? 'not-installed',
      hookRemoved: Object.getOwnPropertyDescriptor(Function.prototype, 'm') === undefined,
      result: globalThis.fixtureResult ?? null,
    })`);

    const tray = Menu.buildFromTemplate([
      { label: 'Discord', enabled: false },
      { type: 'separator' },
      { role: 'quit' },
    ]);
    report.trayLabels = tray.items.map((item) => item.label);

    const settings = await until(
      () => BrowserWindow.getAllWindows().find((window) => window !== main),
      'settings window',
    );
    await until(() => !settings.webContents.isLoading(), 'settings load');
    const ui = (code) => settings.webContents.executeJavaScript(code);
    const snapshot = await ui(`aerisar.call('snapshot')`);
    report.host = snapshot.host;
    const sample = await ui(`aerisar.call('sample')`);
    report.processRoles = sample.latest.processes.map((entry) => entry.role);
    report.samplingStart = await ui(`aerisar.call('alloc-start')`);
    await main.webContents.executeJavaScript(
      `globalThis.kept = Array.from({ length: 20000 }, function retain(_, i) { return { i, pad: [i, i, i, i] }; }); 1`,
    );
    report.allocations = await ui(`aerisar.call('alloc-stop')`);
    report.debuggerDetached = !main.webContents.debugger.isAttached();
    report.settingsFile = JSON.parse(
      fs.readFileSync(path.join(root, 'appdata', 'discord', 'settings.json'), 'utf8'),
    );
  } catch (cause) {
    report.errors.push(String(cause?.stack ?? cause));
  }
  fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report, null, 2));
  app.exit(0);
});

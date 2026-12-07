import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { findRunningDiscord } from '../../src/compatibility/running-host.ts';
import type { IpcEventLike, MenuTemplateItem } from '../../src/main/electron-api.ts';
import { applyStartupMode, QUICK_START_KEY } from '../../src/main/startup.ts';
import { UI_CHANNEL } from '../../src/main/ui.ts';
import {
  aerisarFiles,
  asar,
  bootFixture,
  stockFiles,
  workspace,
  type FakeElectron,
} from '../fixtures/electron-fake.ts';

function ask(run: Awaited<ReturnType<typeof bootFixture>>, url: string): unknown {
  const event: IpcEventLike = {
    sender: { id: 1, getURL: () => url },
    senderFrame: { url },
  };
  run.handlers.get('aerisar:boot')?.(event);
  return event.returnValue;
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

  it('does not count a second launch that quits as an unrecovered startup', async (t) => {
    const startedAt = Date.now() - 1000;
    const crashState = {
      schemaVersion: 1,
      recentIncompleteBootTimestampsMs: [],
      bootInProgressSinceMs: startedAt,
      safeModeLatched: false,
      safeModeReason: null,
      safeModeEnteredAtMs: null,
      lastHealthyBootAtMs: null,
      consecutiveHealthySafeBoots: 0,
    };
    for (const primaryInstance of [false, true]) {
      const run = await bootFixture(t, {
        stock: true,
        crashState,
        primaryInstance,
        onLoadEntry: (electron) => void electron.app.requestSingleInstanceLock?.(),
      });
      const after = JSON.parse(
        await fs.readFile(path.join(run.stateDir, 'crash-state.json'), 'utf8'),
      ) as typeof crashState;
      if (primaryInstance) {
        assert.notEqual(after.bootInProgressSinceMs, startedAt);
        assert.deepEqual(after.recentIncompleteBootTimestampsMs, [startedAt]);
      } else {
        assert.deepEqual(after, crashState);
      }
    }
  });

  it('reports GPU features only once Chromium has published them', async (t) => {
    let compositing = 'disabled_software';
    const run = await bootFixture(t, {
      stock: true,
      gpuStatus: () => ({ gpu_compositing: compositing }),
    });
    const read = () =>
      (invoke(run, 'snapshot') as { capabilities: Record<string, unknown> }).capabilities;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(read()['gpuHardwareAccelerated'], null);
    compositing = 'enabled';
    for (const [name, listener] of run.appListeners) {
      if (name === 'gpu-info-update') {
        (listener as () => void)();
      }
    }
    assert.equal(read()['gpuHardwareAccelerated'], true);
    assert.equal(read()['webgl2Available'], null);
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
  run: { handlers: FakeElectron['handlers']; archiveRoot: string },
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

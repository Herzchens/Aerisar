// Drives the allocation sampler against real renderers. The activity probe is the harness's
// own: the shipped runtime does not wire the sampler in.
'use strict';
const path = require('node:path');
const { BrowserWindow } = require('electron');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const GARBAGE = `for (let i = 0; i < 3000; i += 1) { new Array(5000).fill(i); } 1`;
const KEEP = `globalThis.kept = Array.from({ length: 20000 }, function retain(_, i) { return [i, i, i, i]; }); 1`;
const busy = (ms) =>
  `setTimeout(() => { const end = Date.now() + ${ms}; while (Date.now() < end) {} }, 0); 1`;

const inactive = () =>
  Object.fromEntries(
    [
      'voice',
      'stream',
      'video',
      'media',
      'notification',
      'gatewayHeartbeat',
      'questUi',
      'orionQuests',
    ].map((name) => [name, 'inactive']),
  );
const opened = async () => {
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await window.loadURL('https://discord.com/blank');
  return window;
};

module.exports = async function samplerChecks(root) {
  const { createAllocationSampler } = require(path.join(root, 'sampler.cjs'));
  const results = {};
  const sampler = (contents, commandMs = 10_000) =>
    createAllocationSampler({
      target: () => contents,
      activities: inactive,
      limits: { samplingMs: 60_000, commandMs, deadlineMs: 60_000, activityPollMs: 1000 },
    });

  // Retained versus all sampled allocations.
  for (const mode of ['retained', 'allocated']) {
    const window = await opened();
    const run = sampler(window.webContents);
    const started = await run.start(mode);
    await window.webContents.executeJavaScript(GARBAGE);
    await window.webContents.executeJavaScript(KEEP);
    const outcome = await run.stop();
    results[mode] = {
      started,
      status: outcome.status,
      kind: outcome.report?.kind,
      bytes: outcome.report?.sampledBytes,
      detached: !window.webContents.debugger.isAttached(),
    };
    window.destroy();
  }

  const interrupted = async (interrupt) => {
    const window = await opened();
    const contents = window.webContents;
    const run = sampler(contents);
    await run.start();
    interrupt(window);
    await wait(500);
    const outcome = await run.stop();
    const result = {
      reason: outcome.reason,
      state: run.state(),
      attached: window.isDestroyed() ? false : contents.debugger.isAttached(),
    };
    if (!window.isDestroyed()) window.destroy();
    return result;
  };
  results.externalDetach = await interrupted((window) => window.webContents.debugger.detach());
  results.navigation = await interrupted(
    (window) => void window.loadURL('https://discord.com/blank?next'),
  );
  results.crash = await interrupted((window) => window.webContents.forcefullyCrashRenderer());
  results.destroy = await interrupted((window) => window.destroy());

  const foreign = await opened();
  foreign.webContents.debugger.attach();
  results.foreign = {
    start: await sampler(foreign.webContents).start(),
    stillAttached: foreign.webContents.debugger.isAttached(),
  };
  foreign.destroy();

  // A blocked renderer leaves protocol commands unresolved.
  for (const phase of ['starting', 'stopping']) {
    const window = await opened();
    const run = sampler(window.webContents, 1000);
    const startedAt = Date.now();
    if (phase === 'stopping') await run.start();
    await window.webContents.executeJavaScript(busy(5000));
    await wait(100);
    const first = phase === 'starting' ? await run.start() : null;
    const outcome = await run.stop();
    results[`timeout-${phase}`] = {
      start: first,
      reason: outcome.reason,
      boundedMs: Date.now() - startedAt < 4000,
      attached: window.webContents.debugger.isAttached(),
    };
    window.destroy();
  }
  return results;
};

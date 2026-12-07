/// <reference lib="dom" />
// Session preload, added alongside Discord's own preload (never replacing it). The main
// process registers it only when a renderer feature is enabled.
import { contextBridge, ipcRenderer } from 'electron';
import { installAerisarRenderer, type RendererBootConfig, type RendererStatus } from './runtime.ts';

const TRUSTED_HOSTS = new Set(['discord.com', 'ptb.discord.com', 'canary.discord.com']);

function start(): void {
  if (location.protocol !== 'https:' || !TRUSTED_HOSTS.has(location.hostname)) {
    return;
  }
  const config = ipcRenderer.sendSync('aerisar:boot') as RendererBootConfig | null;
  if (config === null || !config.opt001) {
    return;
  }
  let installed = false;
  const install = (): void => {
    if (!installed) {
      installed = true;
      observer.disconnect();
      contextBridge.executeInMainWorld({ func: installAerisarRenderer, args: [config] });
    }
  };
  // Run just before the first page script, after other preloads have installed hooks.
  // Mutation records are delivered before a parser-inserted script executes.
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeName === 'SCRIPT') {
          install();
          return;
        }
      }
    }
  });
  observer.observe(document, { childList: true, subtree: true });

  addEventListener('load', () => {
    setTimeout(() => {
      const status = contextBridge.executeInMainWorld({
        func: () =>
          (globalThis as unknown as { aerisarStatus?: RendererStatus }).aerisarStatus?.opt001 ??
          'not-installed',
      });
      ipcRenderer.send('aerisar:patch-status', status);
    }, 15_000);
  });
}

start();

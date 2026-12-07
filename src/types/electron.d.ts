// Minimal surface of the host's Electron used by preload scripts. The runtime is Discord's
// own Electron, so no `electron` package is installed or bundled.
declare module 'electron' {
  export const contextBridge: {
    executeInMainWorld(script: {
      func: (...args: never[]) => unknown;
      args?: readonly unknown[];
    }): unknown;
    exposeInMainWorld(key: string, api: unknown): void;
  };
  export const ipcRenderer: {
    send(channel: string, ...args: readonly unknown[]): void;
    sendSync(channel: string, ...args: readonly unknown[]): unknown;
    invoke(channel: string, ...args: readonly unknown[]): Promise<unknown>;
  };
}

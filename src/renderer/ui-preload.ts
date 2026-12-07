// Preload of Aerisar's own settings windows. Exposes one invoke function.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('aerisar', {
  call: (action: string, value?: unknown) => ipcRenderer.invoke('aerisar:ui', action, value),
});

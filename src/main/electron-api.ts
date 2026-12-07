// The subset of Electron's main-process API Aerisar touches, declared so that the runtime
// can be exercised against fakes without an Electron dependency.
import type { DebuggerLike } from '../diagnostics/memory.ts';

export interface WebContentsLike {
  readonly id: number;
  readonly debugger?: DebuggerLike;
  isDestroyed?(): boolean;
  getURL(): string;
  isCurrentlyAudible?(): boolean;
  on(event: string, listener: (...args: never[]) => void): void;
  once(event: string, listener: (...args: never[]) => void): void;
}

export interface WindowLike {
  readonly webContents: WebContentsLike;
  isDestroyed(): boolean;
  isFocused(): boolean;
  isVisible(): boolean;
  focus(): void;
  show(): void;
  getBounds(): { x: number; y: number; width: number; height: number };
  loadFile(file: string, options?: { query?: Record<string, string> }): Promise<void>;
  on(event: string, listener: () => void): void;
}

export interface IpcEventLike {
  readonly sender: { readonly id: number; getURL(): string };
  readonly senderFrame?: { readonly url: string; readonly parent?: unknown } | null;
  returnValue?: unknown;
}

export interface MenuTemplateItem {
  id?: string;
  label?: string;
  role?: string;
  type?: string;
  checked?: boolean;
  enabled?: boolean;
  submenu?: MenuTemplateItem[];
  click?: () => void;
}

/** What Aerisar needs from `app.whenReady()`; a native promise satisfies it. */
export interface ReadyLike {
  then(onReady: (value: unknown) => unknown): Promise<unknown>;
}

export interface ElectronApi {
  readonly app: {
    getPath(name: string): string;
    setName(name: string): void;
    setAppPath?(appPath: string): void;
    whenReady(): ReadyLike;
    on(event: string, listener: (...args: never[]) => void): void;
    removeListener(event: string, listener: (...args: never[]) => void): void;
    getAppMetrics?(): readonly {
      pid: number;
      type: string;
      name?: string;
      creationTime?: number;
      cpu?: { percentCPUUsage?: number };
      memory?: { workingSetSize: number; privateBytes?: number };
    }[];
    getGPUFeatureStatus?(): object;
    relaunch(): void;
    quit(): void;
  };
  readonly BrowserWindow: new (options: Record<string, unknown>) => WindowLike;
  readonly Menu: { buildFromTemplate(template: MenuTemplateItem[]): unknown };
  readonly ipcMain: {
    on(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => void): void;
    handle(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => unknown): void;
    removeListener(
      channel: string,
      listener: (event: IpcEventLike, ...args: unknown[]) => void,
    ): void;
    removeHandler(channel: string): void;
  };
  readonly session: {
    readonly defaultSession: {
      registerPreloadScript?(script: { type: 'frame'; filePath: string }): string;
    };
  };
  readonly screen?:
    | {
        getDisplayMatching(bounds: { x: number; y: number; width: number; height: number }): {
          workArea: { x: number; y: number; width: number; height: number };
        };
      }
    | undefined;
  readonly dialog: {
    showErrorBox(title: string, content: string): void;
    showMessageBoxSync?(options: Record<string, unknown>): number;
  };
}

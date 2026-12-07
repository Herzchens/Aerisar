import vm from 'node:vm';
import { installAerisarRenderer } from '../../src/renderer/runtime.ts';

export interface HarnessStore {
  readonly store: {
    readonly games: Record<string, Record<string, unknown>>;
    readonly usersPlaying: Record<string, unknown>;
  };
  readonly dispatch: (action: { type: string; [key: string]: unknown }) => unknown;
}

export interface Update {
  readonly user: { readonly id: string } | null;
  readonly activities: readonly {
    readonly type: number;
    readonly game?: string | null;
    readonly timestamps?: { readonly start: number };
    readonly explode?: boolean;
  }[];
}

export function patchSource(source: string): string | null {
  const context = vm.createContext({});
  vm.runInContext(`(${installAerisarRenderer.toString()})({opt001:false})`, context);
  return (context as { aerisarPatch: (s: string) => string | null }).aerisarPatch(source);
}

export function loadStore(source: string, resolve?: (activity: unknown) => unknown): HarnessStore {
  const context = vm.createContext({ Date: { now: () => 1000 } });
  const factory = vm.runInContext(`(${source})`, context) as (
    module: unknown,
    exports: object,
    require: unknown,
  ) => void;
  let store: HarnessStore['store'] | undefined;
  let handlers: Record<string, (action: unknown) => unknown> = {};
  class Store {
    constructor(_dispatcher: unknown, table: typeof handlers) {
      handlers = table;
    }
    waitFor(): void {}
    syncWith(): void {}
  }
  const dependency = {
    $: { CUSTOM_STATUS: 4 },
    h: {},
    Ay: { Store },
    A: resolve ?? ((activity: { game?: string | null }) => activity.game ?? null),
    Store,
  };
  // The synthetic fixture reads B.A.Store; the real module reads r.Ay.Store.
  const base = { ...dependency, A: Object.assign(dependency.A, { Store }) };
  const required = (id: number): unknown => (id === 2 ? base : dependency);
  required.d = (_exports: object, _meta: object, getters: { A: HarnessStore['store'] }) => {
    store = getters.A;
  };
  factory({}, {}, required);
  if (store === undefined) {
    throw new Error('factory exported no store');
  }
  return { store, dispatch: (action) => handlers[action.type]?.(action) };
}

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

const snowflake = (n: number): string => String(100_000_000_000_000_000n + BigInt(n) * 7919n);

export function makeBatches(options: {
  readonly seed: number;
  readonly users: number;
  readonly size: number;
  readonly count: number;
}): Update[][] {
  const next = random(options.seed);
  const pick = (n: number): number => Math.floor(next() * n);
  return Array.from({ length: options.count }, () =>
    Array.from({ length: pick(options.size) + 1 }, (): Update => {
      if (next() < 0.03) {
        return { user: null, activities: [] };
      }
      return {
        user: { id: snowflake(pick(options.users)) },
        activities: Array.from({ length: pick(4) }, () => ({
          type: next() < 0.15 ? 4 : 0,
          game: next() < 0.1 ? null : snowflake(1_000_000 + pick(12)),
          ...(next() < 0.5 ? { timestamps: { start: pick(1000) } } : {}),
        })),
      };
    }),
  );
}

makeBatches.warm = (users: number): Update[] =>
  Array.from({ length: users }, (_, i) => ({
    user: { id: snowflake(i) },
    activities: [{ type: 0, game: snowflake(1_000_000 + (i % 12)) }],
  }));

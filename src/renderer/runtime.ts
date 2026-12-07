// Main-world renderer runtime. `installAerisarRenderer` is serialized with
// Function#toString by the preload, so it must stay fully self-contained: no imports,
// no module-scope references. Every uncertainty leaves the original factory untouched.

export interface RendererBootConfig {
  readonly opt001: boolean;
}

export type RendererPatchState =
  | 'pending'
  | 'applied'
  | 'fingerprint-mismatch'
  | 'ambiguous'
  | 'compile-blocked'
  | 'module-not-found';

export interface RendererStatus {
  opt001: RendererPatchState | 'disabled';
}

export function installAerisarRenderer(config: RendererBootConfig): void {
  const scope = globalThis as unknown as {
    aerisarStatus?: RendererStatus;
    aerisarPatch?: (source: string) => string | null;
  };
  if (scope.aerisarStatus !== undefined) {
    return;
  }
  const status: RendererStatus = { opt001: config.opt001 ? 'pending' : 'disabled' };
  scope.aerisarStatus = status;

  // OPT-001: during one PRESENCE_UPDATES batch copy each outer map at most once.
  // A getter that hands an outer map out marks it shared again, so any reference a
  // consumer holds is never mutated afterwards. Nested maps keep stock semantics.
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- the function is serialized into the page
  const patchNowPlaying = (source: string): string | null => {
    const id = String.raw`([A-Za-z_$][\w$]*)`;
    const only = (pattern: string): RegExpExecArray | null => {
      const all = [...source.matchAll(new RegExp(pattern, 'g'))];
      return all.length === 1 ? (all[0] as RegExpExecArray) : null;
    };
    const removal = only(
      String.raw`return null!=${id}\[${id}\]&&\(\1=\{\.\.\.\1\},delete \1\[\2\]\[${id}\],0===Object\.values\(\1\[\2\]\)\.length&&delete \1\[\2\]\),${id}=\{\.\.\.\4\},delete \4\[\3\],!0`,
    );
    const insert = only(
      String.raw`return ${id}=\{\.\.\.\1,\[${id}\]:\{\.\.\.\1\[\2\],\[${id}\.userId\]:\3\}\},${id}=\{\.\.\.\4,\[\3\.userId\]:\{gameId:\2,startedPlaying:\3\.startedPlaying\}\},!0`,
    );
    const batch = only(
      String.raw`PRESENCE_UPDATES:function\(${id}\)\{let\{updates:${id}\}=\1;return \2\.map\(${id}=>${id}\(\3\)\)\.some\(\3=>\3\)\}`,
    );
    const getters = only(
      String.raw`get games\(\)\{return ${id}\}get usersPlaying\(\)\{return ${id}\}`,
    );
    const strict = only(String.raw`"use strict";`);
    if (!removal || !insert || !batch || !getters || !strict || source.includes('$aer')) {
      return null;
    }
    const [, games, game, user, users] = removal as unknown as string[];
    const [, games2, game2, entry, users2] = insert as unknown as string[];
    if (games !== games2 || users !== users2 || getters[1] !== games || getters[2] !== users) {
      return null;
    }
    // No other site may copy either outer map, otherwise the ownership model is wrong.
    const copies = (name: string): number => source.split(`{...${name}}`).length - 1;
    if (copies(games as string) !== 1 || copies(users as string) !== 1) {
      return null;
    }
    const ownGames = `$aerG||(${games}={...${games}},$aerG=$aerB)`;
    const ownUsers = `$aerU||(${users}={...${users}},$aerU=$aerB)`;
    const state =
      '"use strict";let $aerB=!1,$aerG=!1,$aerU=!1;const $aerSet=(o,k,v)=>{"__proto__"===k?' +
      'Object.defineProperty(o,k,{value:v,enumerable:!0,writable:!0,configurable:!0}):o[k]=v};';
    const [, event, updates, item, handler] = batch as unknown as string[];
    return source
      .replace(strict[0], () => state)
      .replace(
        removal[0],
        () =>
          `return null!=${games}[${game}]&&(${ownGames},delete ${games}[${game}][${user}],` +
          `0===Object.values(${games}[${game}]).length&&delete ${games}[${game}]),` +
          `${ownUsers},delete ${users}[${user}],!0`,
      )
      .replace(
        insert[0],
        () =>
          `return ${ownGames},$aerSet(${games},${game2},{...${games}[${game2}],[${entry}.userId]:${entry}}),` +
          `${ownUsers},$aerSet(${users},${entry}.userId,{gameId:${game2},startedPlaying:${entry}.startedPlaying}),!0`,
      )
      .replace(
        batch[0],
        () =>
          `PRESENCE_UPDATES:function(${event}){let{updates:${updates}}=${event};$aerB=!0,$aerG=!1,$aerU=!1;` +
          `try{return ${updates}.map(${item}=>${handler}(${item})).some(${item}=>${item})}` +
          `finally{$aerB=!1,$aerG=!1,$aerU=!1}}`,
      )
      .replace(
        getters[0],
        () => `get games(){return $aerG=!1,${games}}get usersPlaying(){return $aerU=!1,${users}}`,
      );
  };
  scope.aerisarPatch = patchNowPlaying;

  if (!config.opt001) {
    return;
  }

  const patchModules = (modules: Record<string, unknown>): boolean => {
    const matches = Object.keys(modules).filter((key) => {
      const factory = modules[key];
      return (
        typeof factory === 'function' &&
        Function.prototype.toString.call(factory).includes('displayName="NowPlayingStore"')
      );
    });
    const key = matches[0];
    if (key === undefined) {
      return false;
    }
    if (matches.length !== 1) {
      status.opt001 = 'ambiguous';
      return true;
    }
    let source = Function.prototype.toString.call(modules[key]);
    // Webpack object members stringify as `123(e,t,n){...}`, which is not an expression.
    if (!source.startsWith('function') && !source.startsWith('(')) {
      source = `function${source.slice(source.indexOf('('))}`;
    }
    const patched = patchNowPlaying(source);
    if (patched === null) {
      status.opt001 = 'fingerprint-mismatch';
      return true;
    }
    try {
      // Subject to the page CSP. Aerisar never relaxes it.
      // oxlint-disable-next-line no-eval -- compiles the fingerprinted local factory under the page CSP
      modules[key] = (0, eval)(`(${patched})`);
      status.opt001 = 'applied';
    } catch {
      status.opt001 = 'compile-blocked';
    }
    return true;
  };

  // Webpack assigns its module table to `require.m` before the first module runs.
  // Chain onto an existing interceptor (Vencord installs one) instead of replacing it.
  const previous = Object.getOwnPropertyDescriptor(Function.prototype, 'm');
  const restore = (): void => {
    if (previous === undefined) {
      Reflect.deleteProperty(Function.prototype, 'm');
    } else {
      // oxlint-disable-next-line no-extend-native -- restores the interceptor found on entry
      Object.defineProperty(Function.prototype, 'm', previous);
    }
  };
  const intercept = {
    configurable: true,
    enumerable: false,
    set(this: object, modules: unknown) {
      let done = false;
      try {
        if (typeof modules === 'object' && modules !== null) {
          done = patchModules(modules as Record<string, unknown>);
        }
      } catch {
        status.opt001 = 'fingerprint-mismatch';
        done = true;
      }
      if (previous?.set !== undefined) {
        previous.set.call(this, modules);
      } else {
        Object.defineProperty(this, 'm', {
          value: modules,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      // Restore only while the property is still ours; another hook may have replaced it.
      if (done && Object.getOwnPropertyDescriptor(Function.prototype, 'm')?.set === intercept.set) {
        restore();
      }
    },
  };
  // oxlint-disable-next-line no-extend-native -- webpack's module table is only observable here
  Object.defineProperty(Function.prototype, 'm', intercept);

  // Every startup bundle has run by `load`; do not leave the hook behind after that.
  globalThis.addEventListener?.('load', () => {
    if (status.opt001 !== 'pending') {
      return;
    }
    status.opt001 = 'module-not-found';
    if (Object.getOwnPropertyDescriptor(Function.prototype, 'm')?.set === intercept.set) {
      restore();
    }
  });
}

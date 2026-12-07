import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { installAerisarRenderer } from '../../src/renderer/runtime.ts';
import {
  loadStore,
  makeBatches,
  patchSource,
  type Update,
} from '../fixtures/nowplaying-harness.ts';

const member = fs
  .readFileSync(new URL('../fixtures/nowplaying-factory.txt', import.meta.url), 'utf8')
  .trim();
const original = `function${member.slice(member.indexOf('('))}`;
const patched = patchSource(original);
assert.ok(patched !== null);

const json = (value: unknown): string => JSON.stringify(value);

const observed = (source: string): string[] => {
  const seen: { value: object; before: string }[] = [];
  let current: ReturnType<typeof loadStore> | undefined = undefined;
  const store: ReturnType<typeof loadStore> = loadStore(source, (activity) => {
    const value = current?.store.usersPlaying;
    if (value !== undefined) {
      seen.push({ value, before: json(value) });
    }
    return (activity as { game: string }).game;
  });
  current = store;
  const updates: Update[] = ['1', '2', '3'].map((id) => ({
    user: { id },
    activities: [{ type: 0, game: 'g' }],
  }));
  store.dispatch({ type: 'PRESENCE_UPDATES', updates });
  return seen.map((entry) => `${entry.before}|${json(entry.value)}`);
};

const partialState = (source: string): string => {
  const store = loadStore(source, (activity) => {
    if ((activity as { explode?: boolean }).explode) {
      throw new Error('resolver');
    }
    return (activity as { game: string }).game;
  });
  const updates: Update[] = [
    { user: { id: '1' }, activities: [{ type: 0, game: 'g' }] },
    { user: { id: '2' }, activities: [{ type: 0, explode: true }] },
  ];
  assert.throws(() => store.dispatch({ type: 'PRESENCE_UPDATES', updates }));
  return json([store.store.games, store.store.usersPlaying]);
};

describe('OPT-001 NowPlayingStore batch copy-on-write', () => {
  it('matches stock state, return value, ordering, identity and held references', () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const stock = loadStore(original);
      const cow = loadStore(patched);
      const held: [object, object, object, object][] = [];
      for (const [index, updates] of makeBatches({
        seed,
        users: 20,
        size: 14,
        count: 10,
      }).entries()) {
        const before = [stock.store.games, cow.store.games] as const;
        const type = index === 7 ? 'PRESENCES_REPLACE' : 'PRESENCE_UPDATES';
        const action = { type, updates, presences: updates };
        assert.equal(cow.dispatch(action), stock.dispatch(action));
        assert.equal(cow.store.games === before[1], stock.store.games === before[0]);
        assert.equal(json(cow.store.games), json(stock.store.games));
        assert.equal(json(cow.store.usersPlaying), json(stock.store.usersPlaying));
        for (const [stockGames, cowGames, stockUsers, cowUsers] of held) {
          assert.equal(json(cowGames), json(stockGames));
          assert.equal(json(cowUsers), json(stockUsers));
        }
        held.push([
          stock.store.games,
          cow.store.games,
          stock.store.usersPlaying,
          cow.store.usersPlaying,
        ]);
      }
    }
  });

  it('does not mutate a map a consumer read in the middle of a batch', () => {
    assert.deepEqual(observed(patched), observed(original));
  });

  it('keeps partial state identical when an activity resolver throws', () => {
    assert.equal(partialState(patched), partialState(original));
  });

  it('refuses any source whose structure differs or is already transformed', () => {
    assert.equal(patchSource(original.replace('delete M[n][e],', '')), null);
    assert.equal(patchSource(original.replace('"use strict";', '')), null);
    assert.equal(patchSource(patched), null);
    assert.equal(patchSource(original.replace('return M}', 'return {...M}}')), null);
  });

  it('chains an existing module-table interceptor and restores it afterwards', () => {
    const context = vm.createContext({ factorySource: original });
    vm.runInContext(
      `var calls = 0;
       Object.defineProperty(Function.prototype, 'm', { configurable: true, set(v) {
         calls++; Object.defineProperty(this, 'm', { value: v }); } });
       var previous = Object.getOwnPropertyDescriptor(Function.prototype, 'm').set;`,
      context,
    );
    vm.runInContext(`(${installAerisarRenderer.toString()})({ opt001: true })`, context);
    const outcome = vm.runInContext(
      `var table = { 1: (0, eval)('(' + factorySource + ')') };
       var before = table[1];
       function req() {}
       req.m = table;
       [aerisarStatus.opt001, calls, req.m[1] !== before,
        Object.getOwnPropertyDescriptor(Function.prototype, 'm').set === previous];`,
      context,
    ) as unknown[];
    assert.deepEqual([...outcome], ['applied', 1, true, true]);
  });

  it('leaves the original factory when compilation is refused', () => {
    const context = vm.createContext(
      { factorySource: original },
      { codeGeneration: { strings: false } },
    );
    vm.runInContext(`(${installAerisarRenderer.toString()})({ opt001: true })`, context);
    const table: Record<string, unknown> = {
      1: vm.runInContext(`(${original})`, context) as unknown,
    };
    const factory = table['1'];
    const requireLike = vm.runInContext('(function req() {})', context) as { m?: unknown };
    requireLike.m = table;
    assert.equal(table['1'], factory);
    assert.equal(vm.runInContext('aerisarStatus.opt001', context), 'compile-blocked');
  });

  it('removes its module-table hook once the page has loaded without a match', () => {
    const context = vm.createContext({});
    vm.runInContext(
      `var loaded; var addEventListener = (type, fn) => { if (type === 'load') loaded = fn; };`,
      context,
    );
    vm.runInContext(`(${installAerisarRenderer.toString()})({ opt001: true })`, context);
    assert.deepEqual(
      [
        ...(vm.runInContext(
          `loaded?.(); [aerisarStatus.opt001,
             Object.getOwnPropertyDescriptor(Function.prototype, 'm') === undefined];`,
          context,
        ) as unknown[]),
      ],
      ['module-not-found', true],
    );
  });
});

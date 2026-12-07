import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { ConfigStore } from '../../src/config/store.ts';
import {
  PHASE0_FIXTURE_CAPABILITIES,
  DEFAULT_PROTECTED_ACTIVITIES,
} from '../../src/contracts/runtime.ts';
import { createPhase1BuiltinTweaks } from '../../src/registry/builtin-tweaks.ts';
import { TweakRegistry } from '../../src/registry/registry.ts';
import { SettingsController } from '../../src/settings/controller.ts';

const source = fs.readFileSync(new URL('../../src/ui/settings.js', import.meta.url), 'utf8');

// Just enough DOM to execute the page script and read back its text.
class Node {
  children: Node[] = [];
  textContent = '';
  dataset: Record<string, string> = {};
  readonly classList = { toggle: () => undefined };
  readonly listeners = new Map<string, () => void>();
  append(...nodes: Node[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Node[]): void {
    this.children = nodes;
  }
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener);
  }
  setAttribute(): void {}
  removeAttribute(): void {}
  querySelectorAll(): Node[] {
    return this.children;
  }
  text(): string {
    return [this.textContent, ...this.children.map((child) => child.text())].join(' ');
  }
}

async function render(view: string) {
  const registry = TweakRegistry.create(createPhase1BuiltinTweaks());
  assert.ok(registry.ok);
  const controller = new SettingsController(ConfigStore.createDefault(), registry.value, () => ({
    capabilities: PHASE0_FIXTURE_CAPABILITIES,
    protectedActivities: DEFAULT_PROTECTED_ACTIVITIES,
  }));
  const ids = new Map<string, Node>();
  const byId = (id: string): Node | null => {
    if (id === 'search' || id === 'mode') {
      return null;
    }
    const node = ids.get(id) ?? new Node();
    ids.set(id, node);
    return node;
  };
  const calls: string[] = [];
  vm.runInNewContext(source, {
    document: {
      getElementById: byId,
      createElement: () => new Node(),
      body: new Node(),
    },
    location: { search: view },
    navigator: { language: 'vi-VN' },
    URLSearchParams,
    addEventListener: () => undefined,
    aerisar: {
      call: (action: string) => {
        calls.push(action);
        return Promise.resolve({
          settings: controller.snapshot(),
          host: {
            safeModeReasons: [],
            startup: 'standard',
            privacy: 'stock',
            opt001: 'disabled',
            persistence: 'none',
          },
          capabilities: PHASE0_FIXTURE_CAPABILITIES,
          governor: { state: 'foreground', reason: 'foreground' },
          stateDir: 'state',
        });
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const nav = byId('nav') as Node;
  const page = byId('page') as Node;
  const message = byId('message') as Node;
  return { nav, page, message, calls };
}

describe('Local settings page', () => {
  it('renders every approved page without errors', async () => {
    const { nav, page, message } = await render('?view=full');
    assert.equal(nav.children.length, 10);
    for (const item of nav.children) {
      (item as unknown as { onclick: () => void }).onclick();
      assert.match(page.text(), new RegExp(item.textContent.replace('&', '.')));
    }
    assert.equal(message.textContent, '');
  });

  it('renders the compact Control Center with the mode selector', async () => {
    const { page, calls } = await render('?view=compact');
    assert.match(page.text(), /Mode: stock/);
    assert.match(page.text(), /Full settings/);
    assert.deepEqual(calls, ['snapshot']);
  });
});

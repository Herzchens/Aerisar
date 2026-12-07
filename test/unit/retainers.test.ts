import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import v8 from 'node:v8';
import { analyzeRetainers, readHeapSnapshot } from '../../src/diagnostics/retainers.ts';

const NODE_TYPES = ['synthetic', 'object', 'string', 'native'];
const EDGE_TYPES = ['property', 'weak', 'element'];

// [type, name, selfSize, edges: [type, name, target index]]
type SyntheticNode = [string, string, number, [string, string, number][]];

function snapshot(graph: SyntheticNode[]) {
  const strings: string[] = [];
  const intern = (value: string) => {
    strings.push(value);
    return strings.length - 1;
  };
  const nodes: number[] = [];
  const edges: number[] = [];
  for (const [type, name, size, out] of graph) {
    nodes.push(NODE_TYPES.indexOf(type), intern(name), size, out.length);
    for (const [edgeType, edgeName, to] of out) {
      edges.push(EDGE_TYPES.indexOf(edgeType), intern(edgeName), to * 4);
    }
  }
  return {
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'self_size', 'edge_count'],
        node_types: [NODE_TYPES],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [EDGE_TYPES],
      },
    },
    nodes,
    edges,
    strings,
  };
}

const SECRET = 'someone@example.test said hello';

const graph: SyntheticNode[] = [
  [
    'synthetic',
    '',
    0,
    [
      ['property', 'registry', 1],
      ['weak', 'observer', 3],
    ],
  ],
  [
    'object',
    'Registry',
    16,
    [
      ['property', 'cache', 2],
      ['property', SECRET, 4],
    ],
  ],
  ['object', 'Entry', 1000, []],
  ['object', 'WeaklyHeld', 5000, []],
  ['string', SECRET, 200, []],
  ['native', 'Window / https://discord.com/channels/123456789012345678', 8, []],
];

describe('Offline retaining-path analysis', () => {
  it('reports the shortest strong path and never follows weak edges', () => {
    const report = analyzeRetainers(snapshot(graph));
    const entry = report.groups.find((group) => group.type === 'Entry');
    assert.deepEqual(entry?.path, [
      { edge: 'registry', node: 'Registry' },
      { edge: 'cache', node: 'Entry' },
    ]);
    assert.equal(entry?.selfBytes, 1000);
    assert.equal(
      report.groups.some((group) => group.type === 'WeaklyHeld'),
      false,
    );
    assert.equal(report.unreachableNodes, 2);
    assert.equal(report.retainedSizes, 'not-computed');
  });

  it('never emits string contents, data-like keys or page addresses', () => {
    const withNative = structuredClone(graph);
    withNative[2]?.[3].push(['element', '0', 5]);
    const report = JSON.stringify(analyzeRetainers(snapshot(withNative)));
    assert.doesNotMatch(report, /someone|hello|https|123456789012345678/);
    assert.match(report, /\(string\)/);
    assert.match(report, /\(key\)/);
  });

  it('bounds the report and says what it left out', () => {
    const chain: SyntheticNode[] = Array.from({ length: 60 }, (_, index) => [
      'object',
      `Type${String.fromCharCode(65 + (index % 26))}${index}`,
      index,
      index < 59 ? [['property', 'next', index + 1]] : [],
    ]);
    const report = analyzeRetainers(snapshot(chain), { top: 3 });
    assert.equal(report.groups.length, 3);
    assert.equal(report.omittedGroups, 56);
    assert.equal(report.groups[0]?.pathTruncated, true);
    assert.ok((report.groups[0]?.path.length ?? 0) <= 32);
  });

  it('rejects malformed or inconsistent snapshots', () => {
    const dangling = snapshot(graph);
    dangling.edges[2] = 9999;
    const short = snapshot(graph);
    short.edges.pop();
    for (const input of [null, {}, { ...snapshot(graph), nodes: [1] }, dangling, short]) {
      assert.throws(() => analyzeRetainers(input), /Invalid heap snapshot/);
    }
  });

  it('refuses oversized files and reads a real V8 snapshot', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aerisar-heap-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    class AerisarRetained {
      payload = Array.from({ length: 50_000 }, () => 1);
    }
    const holder = { aerisarHolder: [new AerisarRetained()] };
    const file = v8.writeHeapSnapshot(path.join(directory, 'fixture.heapsnapshot'));
    assert.equal(holder.aerisarHolder.length, 1);
    assert.throws(() => readHeapSnapshot(file, 16), /exceeds/);
    const report = analyzeRetainers(readHeapSnapshot(file), { match: 'AerisarRetained' });
    assert.deepEqual(
      report.groups.map((group) => group.type),
      ['AerisarRetained'],
    );
    assert.ok(report.groups[0]?.path.some((step) => step.edge === 'aerisarHolder'));
  });
});

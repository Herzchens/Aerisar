// Offline retaining-path analysis of a heap snapshot the user captured and supplies.
// Aerisar never captures snapshots. A reported path is one shortest strong path to the largest
// instance of a type, not every path keeping it alive, and self size is not retained size.
// String contents are never read into the report.
import fs from 'node:fs';

export interface RetainerStep {
  readonly edge: string;
  readonly node: string;
}

export interface RetainerGroup {
  readonly type: string;
  readonly count: number;
  readonly selfBytes: number;
  readonly path: readonly RetainerStep[];
  /** True when the start of a long path was dropped. */
  readonly pathTruncated: boolean;
}

export interface RetainerReport {
  readonly groups: readonly RetainerGroup[];
  readonly omittedGroups: number;
  /** Nodes with no strong path from the root. */
  readonly unreachableNodes: number;
  readonly retainedSizes: 'not-computed';
}

/** Close to the largest document Node can parse as one string. */
export const MAX_SNAPSHOT_BYTES = 500 * 1024 * 1024;
const MAX_PATH = 32;
const NAMED_TYPES = new Set(['object', 'native', 'closure']);

function invalid(): never {
  throw new Error('Invalid heap snapshot');
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : invalid();
}

function strings(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : invalid();
}

function integers(value: unknown): number[] {
  return Array.isArray(value) && value.every((item) => Number.isSafeInteger(item) && item >= 0)
    ? (value as number[])
    : invalid();
}

// Typed access to the snapshot's flat arrays: an out-of-range index means a corrupt file.
function at(values: ArrayLike<number>, index: number): number {
  return values[index] ?? invalid();
}

// Property keys and class names can carry user data: only short identifiers pass through.
function identifier(value: string, fallback: string): string {
  return /^[A-Za-z_$#][\w$#]{0,63}$/.test(value) && !/\d{6,}/.test(value) ? value : fallback;
}

function field(fields: string[], name: string): number {
  const index = fields.indexOf(name);
  return index < 0 ? invalid() : index;
}

export function readHeapSnapshot(file: string, maxBytes = MAX_SNAPSHOT_BYTES): unknown {
  const { size } = fs.statSync(file);
  if (size > maxBytes) {
    throw new Error(`Heap snapshot of ${size} bytes exceeds the ${maxBytes} byte limit`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

export function analyzeRetainers(
  input: unknown,
  options: { readonly top?: number; readonly match?: string } = {},
): RetainerReport {
  const root = record(input);
  const meta = record(record(root['snapshot'])['meta']);
  const nodeFields = strings(meta['node_fields']);
  const edgeFields = strings(meta['edge_fields']);
  const nodeTypes = strings((meta['node_types'] as unknown[] | undefined)?.[0]);
  const edgeTypes = strings((meta['edge_types'] as unknown[] | undefined)?.[0]);
  const nodes = integers(root['nodes']);
  const edges = integers(root['edges']);
  const names = strings(root['strings']);

  const nodeWidth = nodeFields.length;
  const edgeWidth = edgeFields.length;
  const typeAt = field(nodeFields, 'type');
  const nameAt = field(nodeFields, 'name');
  const sizeAt = field(nodeFields, 'self_size');
  const countAt = field(nodeFields, 'edge_count');
  const edgeTypeAt = field(edgeFields, 'type');
  const edgeNameAt = field(edgeFields, 'name_or_index');
  const toAt = field(edgeFields, 'to_node');
  if (nodes.length === 0 || nodes.length % nodeWidth !== 0) {
    invalid();
  }
  const total = nodes.length / nodeWidth;

  const firstEdge = new Float64Array(total + 1);
  for (let node = 0; node < total; node += 1) {
    firstEdge[node + 1] = at(firstEdge, node) + at(nodes, node * nodeWidth + countAt) * edgeWidth;
  }
  if (firstEdge[total] !== edges.length) {
    invalid();
  }

  // Breadth-first from the root, so every recorded parent lies on a shortest path.
  const parentNode = new Int32Array(total).fill(-1);
  const parentEdge = new Float64Array(total);
  const queue = new Int32Array(total);
  parentNode[0] = 0;
  let queued = 1;
  for (let read = 0; read < queued; read += 1) {
    const node = at(queue, read);
    for (let edge = at(firstEdge, node); edge < at(firstEdge, node + 1); edge += edgeWidth) {
      const to = at(edges, edge + toAt) / nodeWidth;
      if (!Number.isInteger(to) || to >= total) {
        invalid();
      }
      if (edgeTypes[at(edges, edge + edgeTypeAt)] !== 'weak' && parentNode[to] === -1) {
        parentNode[to] = node;
        parentEdge[to] = edge;
        queue[queued] = to;
        queued += 1;
      }
    }
  }

  const describe = (node: number): string => {
    const type = nodeTypes[at(nodes, node * nodeWidth + typeAt)] ?? invalid();
    if (!NAMED_TYPES.has(type)) {
      return `(${type})`;
    }
    const name = names[at(nodes, node * nodeWidth + nameAt)] ?? invalid();
    // DOM and window names append addresses or attributes after the class or tag.
    const head = /^<?([^ />]*)/.exec(name)?.[1] ?? '';
    return identifier(head, `(${type})`);
  };
  const edgeLabel = (edge: number): string => {
    const type = edgeTypes[at(edges, edge + edgeTypeAt)];
    if (type === 'element') {
      return '[]';
    }
    if (type !== 'property' && type !== 'context') {
      return `(${type ?? invalid()})`;
    }
    return identifier(names[at(edges, edge + edgeNameAt)] ?? invalid(), '(key)');
  };

  const groups = new Map<string, { count: number; bytes: number; largest: number; size: number }>();
  for (let read = 1; read < queued; read += 1) {
    const node = at(queue, read);
    const type = describe(node);
    if (options.match !== undefined && type !== options.match) {
      continue;
    }
    const size = at(nodes, node * nodeWidth + sizeAt);
    const group = groups.get(type) ?? { count: 0, bytes: 0, largest: node, size: -1 };
    group.count += 1;
    group.bytes += size;
    if (size > group.size) {
      group.largest = node;
      group.size = size;
    }
    groups.set(type, group);
  }

  const top = Math.max(1, Math.min(options.top ?? 20, 200));
  const ranked = [...groups].toSorted((a, b) => b[1].bytes - a[1].bytes);
  return {
    groups: ranked.slice(0, top).map(([type, group]) => {
      const path: RetainerStep[] = [];
      let node = group.largest;
      while (node !== 0 && path.length < MAX_PATH) {
        path.push({ edge: edgeLabel(at(parentEdge, node)), node: describe(node) });
        node = at(parentNode, node);
      }
      return {
        type,
        count: group.count,
        selfBytes: group.bytes,
        path: path.toReversed(),
        pathTruncated: node !== 0,
      };
    }),
    omittedGroups: Math.max(0, ranked.length - top),
    unreachableNodes: total - queued,
    retainedSizes: 'not-computed',
  };
}

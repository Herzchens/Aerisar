export type RecordBatchOperation<T> =
  | { readonly kind: 'set'; readonly key: string; readonly value: T }
  | { readonly kind: 'delete'; readonly key: string };

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Synthetic batch kernel for plain data records only. Nested values are never mutated,
// cloned or compared structurally. The caller must supply already-resolved operations.
// This is not the Discord NowPlayingStore handler and must not be installed as one.
export function applyRecordBatch<T>(
  original: Readonly<Record<string, T>>,
  operations: readonly RecordBatchOperation<T>[],
): Readonly<Record<string, T>> {
  if (Object.getPrototypeOf(original) !== Object.prototype) {
    throw new TypeError('Batch kernel requires an ordinary data record');
  }
  for (const key of Reflect.ownKeys(original)) {
    if (typeof key !== 'string' || UNSAFE_KEYS.has(key)) {
      throw new TypeError('Unsupported record key');
    }
    const descriptor = Object.getOwnPropertyDescriptor(original, key);
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
      throw new TypeError('Batch kernel requires enumerable own data properties');
    }
  }
  let copy: Record<string, T> | null = null;
  for (const op of operations) {
    if (UNSAFE_KEYS.has(op.key)) {
      throw new TypeError('Unsupported batch key');
    }
    const current: Readonly<Record<string, T>> = copy ?? original;
    if (op.kind === 'delete') {
      if (!Object.hasOwn(current, op.key)) {
        continue;
      }
      copy ??= { ...original };
      delete copy[op.key];
    } else if (op.kind === 'set') {
      // An absent key and an own property with undefined are not equivalent.
      if (Object.hasOwn(current, op.key) && Object.is(current[op.key], op.value)) {
        continue;
      }
      copy ??= { ...original };
      Object.defineProperty(copy, op.key, {
        value: op.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      throw new TypeError('Unsupported batch operation');
    }
  }
  return copy ?? original;
}

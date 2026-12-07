import { createAerisarError, type AerisarError } from './errors.ts';
import { err, ok, type Result } from './result.ts';

export const IPC_CHANNELS = [
  'aerisar:config:get',
  'aerisar:config:preview',
  'aerisar:config:apply',
  'aerisar:config:cancel',
  'aerisar:config:reset',
  'aerisar:registry:list',
  'aerisar:compatibility:status',
  'aerisar:diagnostics:probe',
  'aerisar:diagnostics:summary',
  'aerisar:diagnostics:export',
  'aerisar:recovery:safe-mode',
] as const;

export type IpcChannel = (typeof IPC_CHANNELS)[number];

const IPC_CHANNEL_MAP: ReadonlyMap<string, IpcChannel> = new Map(
  IPC_CHANNELS.map((channel) => [channel, channel]),
);

export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const MAX_IPC_PAYLOAD_DEPTH = 8;
export const MAX_IPC_PAYLOAD_KEYS = 128;
export const MAX_IPC_PAYLOAD_NODES = 512;
export const MAX_IPC_STRING_LENGTH = 8192;

const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;

export const TRUSTED_DISCORD_HOSTS: ReadonlySet<string> = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
]);

export const TRUSTED_AERISAR_ORIGIN = 'aerisar://settings';

export interface IpcSenderContext {
  readonly frameOrigin: string;
  readonly frameUrl: string;
  readonly isMainFrame: boolean;
  readonly webContentsType: 'window' | 'browserView' | 'webview' | 'remote' | 'unknown';
}

export interface ValidateIpcSenderOptions {
  readonly trustedLocalFileUrls?: ReadonlySet<string>;
}

export function validateIpcChannel(channel: unknown): Result<IpcChannel, AerisarError> {
  if (typeof channel !== 'string') {
    return err(
      createAerisarError('IPC_BOUNDARY_REJECTED', 'IPC channel must be a string', {
        metadata: { channelType: typeof channel },
      }),
    );
  }
  const matched = IPC_CHANNEL_MAP.get(channel);
  if (matched === undefined) {
    return err(
      createAerisarError('IPC_BOUNDARY_REJECTED', 'IPC channel is not in the Aerisar allowlist', {
        metadata: { channel: channel.slice(0, 64) },
      }),
    );
  }
  return ok(matched);
}

export function validateIpcSender(
  sender: IpcSenderContext,
  options: ValidateIpcSenderOptions = {},
): Result<IpcSenderContext, AerisarError> {
  if (!sender.isMainFrame || sender.webContentsType !== 'window') {
    return err(
      createAerisarError(
        'IPC_BOUNDARY_REJECTED',
        'IPC caller must originate from a trusted main window frame',
        {
          metadata: {
            isMainFrame: sender.isMainFrame,
            webContentsType: sender.webContentsType,
          },
        },
      ),
    );
  }

  if (sender.frameUrl.includes('\\')) {
    return err(
      createAerisarError('IPC_BOUNDARY_REJECTED', 'IPC sender URL contains disallowed backslash'),
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(sender.frameUrl);
  } catch (cause: unknown) {
    return err(
      createAerisarError('IPC_BOUNDARY_REJECTED', 'Invalid IPC sender frame URL', {
        cause,
      }),
    );
  }

  if (parsedUrl.username !== '' || parsedUrl.password !== '' || parsedUrl.port !== '') {
    return err(
      createAerisarError('IPC_BOUNDARY_REJECTED', 'IPC sender URL contains unexpected auth/port'),
    );
  }

  if (parsedUrl.protocol === 'https:') {
    if (!TRUSTED_DISCORD_HOSTS.has(parsedUrl.hostname)) {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Untrusted HTTPS IPC sender host', {
          metadata: { host: parsedUrl.hostname },
        }),
      );
    }
    if (sender.frameOrigin !== parsedUrl.origin) {
      return err(createAerisarError('IPC_BOUNDARY_REJECTED', 'Mismatched HTTPS IPC sender origin'));
    }
    return ok(sender);
  }

  if (parsedUrl.protocol === 'aerisar:') {
    if (`${parsedUrl.protocol}//${parsedUrl.hostname}` !== TRUSTED_AERISAR_ORIGIN) {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Untrusted aerisar:// IPC host', {
          metadata: { host: parsedUrl.hostname },
        }),
      );
    }
    if (sender.frameOrigin !== TRUSTED_AERISAR_ORIGIN) {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Mismatched aerisar:// IPC sender origin'),
      );
    }
    return ok(sender);
  }

  if (parsedUrl.protocol === 'file:') {
    if (sender.frameOrigin !== 'null' && sender.frameOrigin !== 'file://') {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Invalid frameOrigin for file:// IPC sender'),
      );
    }
    if (
      parsedUrl.hostname !== '' ||
      parsedUrl.pathname.startsWith('//') ||
      /%2f|%5c|%2e%2e|(?:^|\/)\.\.(?:\/|$)/i.test(sender.frameUrl) ||
      /%2f|%5c|%2e%2e|(?:^|\/)\.\.(?:\/|$)/i.test(parsedUrl.pathname) ||
      parsedUrl.search !== '' ||
      parsedUrl.hash !== ''
    ) {
      return err(
        createAerisarError(
          'IPC_BOUNDARY_REJECTED',
          'file:// IPC sender must be a clean local path without host, UNC prefix, query, or hash',
        ),
      );
    }
    const trustedFiles = options.trustedLocalFileUrls;
    if (trustedFiles === undefined) {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Untrusted local file:// IPC sender URL'),
      );
    }

    let matched = false;
    for (const candidate of trustedFiles) {
      if (candidate.includes('\\') || /%2f|%5c|%2e%2e|(?:^|\/)\.\.(?:\/|$)/i.test(candidate)) {
        continue;
      }
      try {
        const trustedUrl = new URL(candidate);
        if (
          trustedUrl.protocol === 'file:' &&
          trustedUrl.hostname === '' &&
          !trustedUrl.pathname.startsWith('//') &&
          !/%2f|%5c|%2e%2e|(?:^|\/)\.\.(?:\/|$)/i.test(trustedUrl.pathname) &&
          trustedUrl.search === '' &&
          trustedUrl.hash === '' &&
          trustedUrl.href === parsedUrl.href
        ) {
          matched = true;
          break;
        }
      } catch {
        // Ignore malformed trusted URL config entry
      }
    }

    if (!matched) {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Untrusted local file:// IPC sender URL'),
      );
    }
    return ok(sender);
  }

  return err(
    createAerisarError('IPC_BOUNDARY_REJECTED', 'Untrusted IPC sender protocol', {
      metadata: { protocol: parsedUrl.protocol },
    }),
  );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function assertSafeJsonStructure(
  value: unknown,
  maxDepth = MAX_IPC_PAYLOAD_DEPTH,
  maxKeys = MAX_IPC_PAYLOAD_KEYS,
  maxNodes = MAX_IPC_PAYLOAD_NODES,
): Result<unknown, AerisarError> {
  const activeAncestors = new WeakSet<object>();
  let keyCount = 0;
  let nodeCount = 0;

  function visit(node: unknown, depth: number): Result<void, AerisarError> {
    if (depth > maxDepth) {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Payload exceeds maximum nesting depth', {
          metadata: { maxDepth },
        }),
      );
    }

    nodeCount += 1;
    if (nodeCount > maxNodes) {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Payload exceeds maximum node count', {
          metadata: { maxNodes },
        }),
      );
    }

    if (
      node === null ||
      typeof node === 'boolean' ||
      (typeof node === 'number' && Number.isFinite(node))
    ) {
      return ok(undefined);
    }

    if (typeof node === 'string') {
      if (node.length > MAX_IPC_STRING_LENGTH) {
        return err(
          createAerisarError('IPC_BOUNDARY_REJECTED', 'Payload string exceeds maximum length', {
            metadata: { length: node.length, maxLength: MAX_IPC_STRING_LENGTH },
          }),
        );
      }
      return ok(undefined);
    }

    if (typeof node !== 'object') {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Unsupported non-JSON value in payload', {
          metadata: { type: typeof node },
        }),
      );
    }

    if (activeAncestors.has(node)) {
      return err(
        createAerisarError('IPC_BOUNDARY_REJECTED', 'Circular reference detected in payload'),
      );
    }
    activeAncestors.add(node);

    try {
      if (Array.isArray(node)) {
        if (node.length > maxNodes) {
          return err(
            createAerisarError(
              'IPC_BOUNDARY_REJECTED',
              'Payload array exceeds maximum node count',
              {
                metadata: { maxNodes },
              },
            ),
          );
        }
        for (const key of Object.getOwnPropertyNames(node)) {
          if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            return err(
              createAerisarError(
                'PROTOTYPE_POLLUTION_REJECTED',
                'Forbidden prototype key detected in input array',
                { metadata: { key } },
              ),
            );
          }
          if (key === 'length') {
            continue;
          }
          const isValidIndex =
            ARRAY_INDEX_KEY_RE.test(key) && Number(key) >= 0 && Number(key) < node.length;
          if (!isValidIndex) {
            return err(
              createAerisarError(
                'IPC_BOUNDARY_REJECTED',
                'Payload array contains unexpected non-index property',
                { metadata: { key: key.slice(0, 48) } },
              ),
            );
          }
        }
        for (const item of node) {
          const res = visit(item, depth + 1);
          if (!res.ok) {
            return res;
          }
        }
        return ok(undefined);
      }

      if (!isPlainObject(node)) {
        return err(
          createAerisarError('IPC_BOUNDARY_REJECTED', 'Payload contains non-plain object instance'),
        );
      }

      // Check raw own property names including non-enumerable keys like parsed __proto__
      const rawKeys = Object.getOwnPropertyNames(node);
      for (const key of rawKeys) {
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
          return err(
            createAerisarError(
              'PROTOTYPE_POLLUTION_REJECTED',
              'Forbidden prototype key detected in input object',
              { metadata: { key } },
            ),
          );
        }
        keyCount += 1;
        if (keyCount > maxKeys) {
          return err(
            createAerisarError('IPC_BOUNDARY_REJECTED', 'Payload exceeds maximum key count', {
              metadata: { maxKeys },
            }),
          );
        }
        const res = visit(node[key], depth + 1);
        if (!res.ok) {
          return res;
        }
      }

      return ok(undefined);
    } finally {
      activeAncestors.delete(node);
    }
  }

  const validation = visit(value, 0);
  if (!validation.ok) {
    return validation;
  }
  return ok(value);
}

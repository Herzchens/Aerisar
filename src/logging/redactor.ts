export const REDACTED_MARKER = '[REDACTED]';

export interface RedactionOptions {
  readonly maxDepth?: number;
  readonly maxStringLength?: number;
  readonly maxKeys?: number;
  readonly maxArrayItems?: number;
}

const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_STRING_LENGTH = 512;
const DEFAULT_MAX_KEYS = 64;
const DEFAULT_MAX_ARRAY_ITEMS = 32;

const SENSITIVE_KEY_NAMES: ReadonlySet<string> = new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'authorization',
  'auth',
  'password',
  'passwd',
  'secret',
  'cookie',
  'cookies',
  'session',
  'sessionid',
  'privatekey',
  'apikey',
  'email',
  'username',
  'displayname',
  'globalname',
  'userid',
  'channelid',
  'guildid',
  'authorid',
  'content',
  'message',
  'messages',
  'rawevent',
  'payload',
  'webhook',
  'webhookurl',
  'heapsnapshot',
  'memorydump',
]);

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const DISCORD_MFA_TOKEN_RE = /\bmfa\.[A-Za-z0-9_-]{20,}\b/g;
const DISCORD_USER_TOKEN_RE = /\b[MN][A-Za-z\d]{22,40}\.[A-Za-z\d_-]{6,8}\.[A-Za-z\d_-]{27,}\b/g;
const AUTH_SCHEME_RE = /\b(Bearer|Bot|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const INLINE_SECRET_RE =
  /(["']?)\b(token|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|cookie|api[_-]?key)\1\s*([:=])\s*(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s,;'"`}\]]+)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const QUOTED_WIN_USER_PATH_RE = /(["'])([A-Za-z]:(?:\\Users\\|\/Users\/)[^'"\r\n]+)\1/gi;
const WIN_USER_PATH_BACKSLASH_RE =
  /[A-Za-z]:\\Users\\(?:[^\\/:*?"<>|\r\n'"`,;|)]+\\)+[^\s'"`,;|)\r\n]+(?:\s+[^\s\\/:*?"<>|\r\n'"`,;|)]+\.[A-Za-z0-9]{1,8}\b)?|[A-Za-z]:\\Users\\[^\\/:*?"<>|\r\n'"`,;|)]+(?=$|[\r\n'"`,;|)])|[A-Za-z]:\\Users\\[^\s\\/:*?"<>|\r\n]+/gi;
const WIN_USER_PATH_SLASH_RE =
  /[A-Za-z]:\/Users\/(?:[^/:*?"<>|\r\n'"`,;|)]+\/)+[^\s'"`,;|)\r\n]+(?:\s+[^\s/:*?"<>|\r\n'"`,;|)]+\.[A-Za-z0-9]{1,8}\b)?|[A-Za-z]:\/Users\/[^/:*?"<>|\r\n'"`,;|)]+(?=$|[\r\n'"`,;|)])|[A-Za-z]:\/Users\/[^\s/:*?"<>|\r\n]+/gi;
const QUOTED_POSIX_HOME_PATH_RE = /(["'])(\/(?:home|Users)\/[^'"\r\n]+)\1/g;
const POSIX_HOME_PATH_RE =
  /\/(?:home|Users)\/(?:[^/\r\n'"`,;|)]+\/)+[^\s'"`,;|)\r\n]+(?:\s+[^\s/\r\n'"`,;|)]+\.[A-Za-z0-9]{1,8}\b)?|\/(?:home|Users)\/[^/\r\n'"`,;|)]+(?=$|[\r\n'"`,;|)])|\/(?:home|Users)\/[^\s'"`,;|)\r\n]+/g;

function normalizeKeyName(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_NAMES.has(normalizeKeyName(key));
}

export function redactString(input: string, maxLength = DEFAULT_MAX_STRING_LENGTH): string {
  let out = input
    .replace(PEM_PRIVATE_KEY_RE, '[REDACTED:PRIVATE_KEY]')
    .replace(DISCORD_MFA_TOKEN_RE, '[REDACTED:TOKEN]')
    .replace(DISCORD_USER_TOKEN_RE, '[REDACTED:TOKEN]')
    .replace(AUTH_SCHEME_RE, '$1 [REDACTED:CREDENTIAL]')
    .replace(INLINE_SECRET_RE, (match: string, keyQuote: string, key: string, sep: string) => {
      const trimmed = match.trimEnd();
      const isDoubleQuoted = trimmed.endsWith('"');
      const isSingleQuoted = trimmed.endsWith("'");
      const valuePart = isDoubleQuoted
        ? `"${REDACTED_MARKER}"`
        : isSingleQuoted
          ? `'${REDACTED_MARKER}'`
          : REDACTED_MARKER;
      const sepIndex = match.indexOf(sep);
      const hasSpaceAfterSep =
        sep === ':' && sepIndex >= 0 && /\s/.test(match.slice(sepIndex + 1, sepIndex + 2));
      return `${keyQuote}${key}${keyQuote}${sep}${hasSpaceAfterSep ? ' ' : ''}${valuePart}`;
    })
    .replace(EMAIL_RE, '[REDACTED:EMAIL]')
    .replace(QUOTED_WIN_USER_PATH_RE, (_m: string, q: string) => `${q}<USER_HOME>${q}`)
    .replace(WIN_USER_PATH_BACKSLASH_RE, '<USER_HOME>')
    .replace(WIN_USER_PATH_SLASH_RE, '<USER_HOME>')
    .replace(QUOTED_POSIX_HOME_PATH_RE, (_m: string, q: string) => `${q}<USER_HOME>${q}`)
    .replace(POSIX_HOME_PATH_RE, '<USER_HOME>');

  if (maxLength > 0 && out.length > maxLength) {
    out = `${out.slice(0, maxLength)}…[truncated]`;
  }
  return out;
}

export type SanitizedLogValue =
  | string
  | number
  | boolean
  | null
  | readonly SanitizedLogValue[]
  | { readonly [key: string]: SanitizedLogValue };

export function isSanitizedRecord(
  value: SanitizedLogValue,
): value is { readonly [key: string]: SanitizedLogValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function redactValue(value: unknown, options: RedactionOptions = {}): SanitizedLogValue {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxStringLength = options.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH;
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  const maxArrayItems = options.maxArrayItems ?? DEFAULT_MAX_ARRAY_ITEMS;
  const seen = new WeakSet<object>();

  function visit(current: unknown, depth: number): SanitizedLogValue {
    if (current === null || current === undefined) {
      return null;
    }
    if (typeof current === 'boolean') {
      return current;
    }
    if (typeof current === 'number') {
      return Number.isFinite(current) ? current : String(current);
    }
    if (typeof current === 'bigint') {
      return current.toString();
    }
    if (typeof current === 'string') {
      return redactString(current, maxStringLength);
    }
    if (typeof current === 'symbol' || typeof current === 'function') {
      return `[${typeof current}]`;
    }

    if (depth >= maxDepth) {
      return '[MaxDepth]';
    }

    if (typeof current !== 'object') {
      return '[Unsupported]';
    }

    if (seen.has(current)) {
      return '[Circular]';
    }
    seen.add(current);

    if (current instanceof Error) {
      return {
        name: redactString(current.name, 64),
        message: redactString(current.message, maxStringLength),
      };
    }

    if (Array.isArray(current)) {
      const limit = Math.min(current.length, maxArrayItems);
      const items: SanitizedLogValue[] = [];
      for (let i = 0; i < limit; i += 1) {
        items.push(visit(current[i], depth + 1));
      }
      if (current.length > limit) {
        items.push(`[+${current.length - limit} truncated items]`);
      }
      return items;
    }

    const record: Record<string, SanitizedLogValue> = {};
    const entries = Object.entries(current);
    const limit = Math.min(entries.length, maxKeys);
    for (let i = 0; i < limit; i += 1) {
      const entry = entries[i];
      if (entry === undefined) {
        continue;
      }
      const [key, rawProp] = entry;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      if (isSensitiveKey(key)) {
        record[key] = REDACTED_MARKER;
      } else {
        record[key] = visit(rawProp, depth + 1);
      }
    }
    if (entries.length > limit) {
      record['_truncatedKeys'] = entries.length - limit;
    }
    return record;
  }

  return visit(value, 0);
}

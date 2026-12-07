import {
  isSanitizedRecord,
  redactString,
  redactValue,
  type SanitizedLogValue,
} from './redactor.ts';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export interface LogEntry {
  readonly seq: number;
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly scope: string;
  readonly message: string;
  readonly context?: Readonly<Record<string, SanitizedLogValue>>;
}

export interface RingBufferLoggerOptions {
  readonly capacity?: number;
  readonly minLevel?: LogLevel;
  readonly now?: () => Date;
  readonly onEntry?: (entry: LogEntry) => void;
}

const DEFAULT_CAPACITY = 256;
const MIN_CAPACITY = 16;
const MAX_CAPACITY = 4096;

export class RingBufferLogger {
  readonly #capacity: number;
  #minLevel: LogLevel;
  readonly #now: () => Date;
  readonly #onEntry: ((entry: LogEntry) => void) | undefined;
  readonly #buffer: (LogEntry | undefined)[];
  #head = 0;
  #count = 0;
  #seq = 0;
  #notifying = false;
  #callbackFailureCount = 0;

  constructor(options: RingBufferLoggerOptions = {}) {
    const requested =
      options.capacity !== undefined && Number.isFinite(options.capacity)
        ? options.capacity
        : DEFAULT_CAPACITY;
    this.#capacity = Math.max(MIN_CAPACITY, Math.min(MAX_CAPACITY, Math.trunc(requested)));
    this.#minLevel = options.minLevel ?? 'info';
    this.#now = options.now ?? (() => new Date());
    this.#onEntry = options.onEntry;
    this.#buffer = Array.from<LogEntry | undefined>({ length: this.#capacity });
  }

  get capacity(): number {
    return this.#capacity;
  }

  get size(): number {
    return this.#count;
  }

  get callbackFailureCount(): number {
    return this.#callbackFailureCount;
  }

  get minLevel(): LogLevel {
    return this.#minLevel;
  }

  setMinLevel(level: LogLevel): void {
    this.#minLevel = level;
  }

  log(
    level: LogLevel,
    scope: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): LogEntry | null {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[this.#minLevel]) {
      return null;
    }

    this.#seq += 1;
    const sanitizedScope = redactString(scope, 64);
    const sanitizedMessage = redactString(message, 512);

    const entryBase: {
      seq: number;
      timestamp: string;
      level: LogLevel;
      scope: string;
      message: string;
      context?: Readonly<Record<string, SanitizedLogValue>>;
    } = {
      seq: this.#seq,
      timestamp: this.#now().toISOString(),
      level,
      scope: sanitizedScope,
      message: sanitizedMessage,
    };

    if (context !== undefined) {
      const redactedContext = redactValue(context);
      if (isSanitizedRecord(redactedContext)) {
        entryBase.context = redactedContext;
      } else {
        entryBase.context = { status: 'Context omitted by redaction budget' };
      }
    }

    const writeIndex = (this.#head + this.#count) % this.#capacity;
    if (this.#count < this.#capacity) {
      this.#buffer[writeIndex] = entryBase;
      this.#count += 1;
    } else {
      this.#buffer[this.#head] = entryBase;
      this.#head = (this.#head + 1) % this.#capacity;
    }

    if (this.#onEntry !== undefined && !this.#notifying) {
      this.#notifying = true;
      try {
        this.#onEntry(structuredClone(entryBase));
      } catch {
        this.#callbackFailureCount += 1;
      } finally {
        this.#notifying = false;
      }
    }

    return structuredClone(entryBase);
  }

  debug(
    scope: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): LogEntry | null {
    return this.log('debug', scope, message, context);
  }

  info(
    scope: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): LogEntry | null {
    return this.log('info', scope, message, context);
  }

  warn(
    scope: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): LogEntry | null {
    return this.log('warn', scope, message, context);
  }

  error(
    scope: string,
    message: string,
    context?: Readonly<Record<string, unknown>>,
  ): LogEntry | null {
    return this.log('error', scope, message, context);
  }

  exportEntries(): readonly LogEntry[] {
    const out: LogEntry[] = [];
    for (let i = 0; i < this.#count; i += 1) {
      const idx = (this.#head + i) % this.#capacity;
      const item = this.#buffer[idx];
      if (item !== undefined) {
        out.push(structuredClone(item));
      }
    }
    return out;
  }

  clear(): void {
    this.#buffer.fill(undefined);
    this.#head = 0;
    this.#count = 0;
  }
}

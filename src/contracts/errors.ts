export const AERISAR_ERROR_CODES = [
  'INVALID_INPUT',
  'SCHEMA_VALIDATION_FAILED',
  'CONFIG_MIGRATION_FAILED',
  'PROTOTYPE_POLLUTION_REJECTED',
  'IPC_BOUNDARY_REJECTED',
  'PATH_TRAVERSAL_REJECTED',
  'REGISTRY_DUPLICATE_ID',
  'REGISTRY_INVALID_GRAPH',
  'TWEAK_EXECUTION_FAILED',
  'TWEAK_UNAVAILABLE',
  'CONFLICT_DETECTED',
  'UNSUPPORTED_TOPOLOGY',
  'INTEGRITY_MISMATCH',
  'PACKAGING_FAILED',
  'IO_FAILED',
  'BOOTSTRAP_FAILED',
  'LOCK_CONTENTION',
  'TRANSACTION_FAILED',
  'RECURSIVE_DELEGATION_REJECTED',
  'CRASH_LOOP_SAFE_MODE',
  'LIVE_MUTATION_FORBIDDEN',
] as const;

export type AerisarErrorCode = (typeof AERISAR_ERROR_CODES)[number];

export type PrimitiveMetadata = string | number | boolean | null;

export interface AerisarError {
  readonly code: AerisarErrorCode;
  readonly message: string;
  readonly recoverable: boolean;
  readonly causeMessage?: string;
  readonly metadata?: Readonly<Record<string, PrimitiveMetadata>>;
}

export interface CreateAerisarErrorOptions {
  readonly recoverable?: boolean;
  readonly cause?: unknown;
  readonly metadata?: Readonly<Record<string, PrimitiveMetadata>>;
}

export function extractCauseMessage(cause: unknown): string | undefined {
  if (cause === undefined || cause === null) {
    return undefined;
  }
  if (cause instanceof Error) {
    return cause.message;
  }
  if (typeof cause === 'string') {
    return cause;
  }
  if (typeof cause === 'number' || typeof cause === 'boolean' || typeof cause === 'bigint') {
    return String(cause);
  }
  return '[non-primitive cause]';
}

export function createAerisarError(
  code: AerisarErrorCode,
  message: string,
  options: CreateAerisarErrorOptions = {},
): AerisarError {
  const causeMessage = extractCauseMessage(options.cause);
  const base: {
    code: AerisarErrorCode;
    message: string;
    recoverable: boolean;
    causeMessage?: string;
    metadata?: Readonly<Record<string, PrimitiveMetadata>>;
  } = {
    code,
    message,
    recoverable: options.recoverable ?? true,
  };

  if (causeMessage !== undefined) {
    base.causeMessage = causeMessage;
  }
  if (options.metadata !== undefined) {
    base.metadata = options.metadata;
  }

  return base;
}

export function formatErrorSummary(error: AerisarError): string {
  return error.causeMessage !== undefined
    ? `[${error.code}] ${error.message} (cause: ${error.causeMessage})`
    : `[${error.code}] ${error.message}`;
}

/**
 * The error taxonomy. Every failure the platform raises is one of these.
 *
 * Route handlers never build an HTTP status by hand: they throw an AppError
 * and a single translator turns it into a response. That keeps the status
 * code next to the reason for it instead of scattered across 53 handlers.
 *
 * `clientMessage` is what a user may see. `message` and `context` are for
 * logs only and may name internal detail, such as which tax rule fired.
 * Nothing reads `context` into a response.
 */

export type ErrorKind =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'validation'
  | 'unsupported'
  | 'tenant_violation'
  | 'internal';

const STATUS_BY_KIND: Record<ErrorKind, number> = {
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  validation: 422,
  unsupported: 501,
  // A tenant violation is a bug or an attack, never a routine outcome.
  // It answers 404 so a prober cannot use the status to confirm that an
  // id exists in another business.
  tenant_violation: 404,
  internal: 500,
};

/** Detail attached for logs. Never serialised into a response. */
export type ErrorContext = Record<string, string | number | boolean | null>;

export class AppError extends Error {
  readonly kind: ErrorKind;
  readonly clientMessage: string;
  readonly context: ErrorContext;

  constructor(
    kind: ErrorKind,
    message: string,
    options: { clientMessage?: string; context?: ErrorContext; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.kind = kind;
    this.clientMessage = options.clientMessage ?? defaultClientMessage(kind);
    this.context = options.context ?? {};
    Error.captureStackTrace?.(this, AppError);
  }

  get status(): number {
    return STATUS_BY_KIND[this.kind];
  }
}

function defaultClientMessage(kind: ErrorKind): string {
  switch (kind) {
    case 'unauthenticated':
      return 'Sign in to continue.';
    case 'forbidden':
      return 'You do not have access to this.';
    case 'not_found':
    case 'tenant_violation':
      return 'Not found.';
    case 'conflict':
      return 'That changed while you were working. Reload and try again.';
    case 'validation':
      return 'Some of that is not valid.';
    case 'unsupported':
      return 'That is not supported yet.';
    case 'internal':
      return 'Something went wrong on our end.';
  }
}

export const unauthenticated = (message: string, context?: ErrorContext): AppError =>
  new AppError('unauthenticated', message, context === undefined ? {} : { context });

export const forbidden = (message: string, context?: ErrorContext): AppError =>
  new AppError('forbidden', message, context === undefined ? {} : { context });

export const notFound = (message: string, context?: ErrorContext): AppError =>
  new AppError('not_found', message, context === undefined ? {} : { context });

export const conflict = (message: string, context?: ErrorContext): AppError =>
  new AppError('conflict', message, context === undefined ? {} : { context });

export const validation = (message: string, clientMessage: string, context?: ErrorContext): AppError =>
  new AppError('validation', message, context === undefined ? { clientMessage } : { clientMessage, context });

/**
 * Raised by a feature that is deliberately not built. Levied invoice tax uses
 * this: it must fail loudly, never quietly return zero tax on a real invoice.
 */
export const unsupported = (message: string, context?: ErrorContext): AppError =>
  new AppError('unsupported', message, context === undefined ? {} : { context });

export const tenantViolation = (message: string, context?: ErrorContext): AppError =>
  new AppError('tenant_violation', message, context === undefined ? {} : { context });

export const internal = (message: string, cause?: unknown): AppError =>
  new AppError('internal', message, cause === undefined ? {} : { cause });

export const isAppError = (value: unknown): value is AppError => value instanceof AppError;

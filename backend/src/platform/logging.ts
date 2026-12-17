/**
 * Structured logging.
 *
 * One line of JSON per event so Vercel's log view can be filtered. The
 * redaction list is not decoration: an AppError's `context` is written here
 * verbatim, and tax provenance and authorization failures both put internal
 * detail in context by design (decision A10 keeps provenance internal but
 * auditable). A token or a secret must never ride along with it.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFields = Record<string, unknown>;

const REDACTED_KEYS = [
  'password',
  'password_hash',
  'token',
  'authorization',
  'jwt',
  'secret',
  'api_key',
  'apikey',
  'join_code',
  'last_four',
];

const shouldRedact = (key: string): boolean => {
  const lower = key.toLowerCase();
  return REDACTED_KEYS.some((needle) => lower.includes(needle));
};

export function redact(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (shouldRedact(key)) {
      out[key] = '[redacted]';
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = redact(value as LogFields);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger that carries fields into every later line, e.g. request_id. */
  child(fields: LogFields): Logger;
}

export interface LogSink {
  (line: string): void;
}

export function createLogger(
  base: LogFields = {},
  sink: LogSink = (line) => process.stdout.write(`${line}\n`),
): Logger {
  const write = (level: LogLevel, message: string, fields?: LogFields): void => {
    const entry = {
      level,
      message,
      time: new Date().toISOString(),
      ...redact({ ...base, ...(fields ?? {}) }),
    };
    sink(JSON.stringify(entry));
  };

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    child: (fields) => createLogger({ ...base, ...fields }, sink),
  };
}

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger, redact } from './logging';

const capture = (): { lines: string[]; sink: (line: string) => void } => {
  const lines: string[] = [];
  return { lines, sink: (line) => lines.push(line) };
};

describe('log redaction', () => {
  it('redacts anything whose key names a secret', () => {
    const out = redact({
      email: 'crew@example.com',
      password_hash: '$2b$10$abc',
      authorization: 'Bearer eyJ',
      join_code: '482910',
      total_cents: 1200,
    });
    assert.equal(out['password_hash'], '[redacted]');
    assert.equal(out['authorization'], '[redacted]');
    assert.equal(out['join_code'], '[redacted]');
    assert.equal(out['email'], 'crew@example.com');
    assert.equal(out['total_cents'], 1200);
  });

  it('redacts inside nested objects, where error context arrives', () => {
    const out = redact({ context: { user_id: 'u1', jwt: 'eyJhbGci' } });
    const context = out['context'] as Record<string, unknown>;
    assert.equal(context['jwt'], '[redacted]');
    assert.equal(context['user_id'], 'u1');
  });

  it('redacts the client link last-four check', () => {
    assert.equal(redact({ last_four: '4821' })['last_four'], '[redacted]');
  });
});

describe('logger', () => {
  it('writes one JSON line carrying level, message and fields', () => {
    const { lines, sink } = capture();
    createLogger({}, sink).info('receipt extracted', { receipt_id: 'r1' });
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    assert.equal(entry['level'], 'info');
    assert.equal(entry['message'], 'receipt extracted');
    assert.equal(entry['receipt_id'], 'r1');
    assert.equal(typeof entry['time'], 'string');
  });

  it('carries child fields into every later line', () => {
    const { lines, sink } = capture();
    const logger = createLogger({ request_id: 'req-1' }, sink).child({ business_id: 'b1' });
    logger.warn('slow query');
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    assert.equal(entry['request_id'], 'req-1');
    assert.equal(entry['business_id'], 'b1');
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AppError, isAppError, tenantViolation, unsupported, validation } from './errors';

describe('error taxonomy', () => {
  it('maps every kind to the status the handler would have written by hand', () => {
    const expected: Array<[ConstructorParameters<typeof AppError>[0], number]> = [
      ['unauthenticated', 401],
      ['forbidden', 403],
      ['not_found', 404],
      ['conflict', 409],
      ['validation', 422],
      ['unsupported', 501],
      ['tenant_violation', 404],
      ['internal', 500],
    ];
    for (const [kind, status] of expected) {
      assert.equal(new AppError(kind, 'test').status, status, `${kind} should be ${String(status)}`);
    }
  });

  it('answers a tenant violation with 404, never 403', () => {
    assert.equal(tenantViolation('probe').status, 404);
  });

  it('fails loudly for an unsupported feature instead of returning a default', () => {
    const error = unsupported('levied invoice tax is not implemented');
    assert.equal(error.status, 501);
    assert.equal(error.clientMessage, 'That is not supported yet.');
  });

  it('keeps context out of the client message', () => {
    const error = validation('rate 0.07 came from job override', 'Check the tax rate.', {
      source: 'job_override',
    });
    assert.equal(error.clientMessage, 'Check the tax rate.');
    assert.equal(error.context['source'], 'job_override');
    assert.equal(error.clientMessage.includes('job_override'), false);
  });

  it('is recognisable after crossing a module boundary', () => {
    assert.ok(isAppError(tenantViolation('x')));
    assert.equal(isAppError(new Error('plain')), false);
  });

  it('preserves a cause for the log without exposing it', () => {
    const root = new Error('ECONNRESET');
    const error = new AppError('internal', 'firestore write failed', { cause: root });
    assert.equal(error.cause, root);
    assert.equal(error.clientMessage, 'Something went wrong on our end.');
  });
});

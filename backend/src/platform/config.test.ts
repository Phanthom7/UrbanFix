import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractionAvailable, loadConfig } from './config';

describe('config', () => {
  it('refuses to boot without a JWT secret', () => {
    assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /JWT_SECRET/);
  });

  it('defaults the environment to development and the port to 3000', () => {
    const config = loadConfig({ JWT_SECRET: 's' });
    assert.equal(config.env, 'development');
    assert.equal(config.port, 3000);
    assert.equal(config.isProduction, false);
  });

  it('recognises staging, which decision D31 adds', () => {
    assert.equal(loadConfig({ JWT_SECRET: 's', NODE_ENV: 'staging' }).env, 'staging');
  });

  it('reports extraction unavailable while the API key is absent', () => {
    const config = loadConfig({ JWT_SECRET: 's' });
    assert.equal(config.anthropicApiKey, undefined);
    assert.equal(extractionAvailable(config), false);
  });

  it('treats a blank value as absent rather than as an empty key', () => {
    const config = loadConfig({ JWT_SECRET: 's', ANTHROPIC_API_KEY: '   ' });
    assert.equal(extractionAvailable(config), false);
  });

  it('rejects a port that is not a number', () => {
    assert.throws(() => loadConfig({ JWT_SECRET: 's', PORT: 'http' }), /PORT/);
  });
});

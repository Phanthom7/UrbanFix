/**
 * Configuration, read once and validated at boot.
 *
 * The point is that a missing JWT_SECRET kills the process at startup rather
 * than producing a signed-with-undefined token at 2am. Optional values are
 * typed as optional so a caller has to handle absence instead of discovering
 * it at runtime.
 *
 * No value here is ever logged. config.ts holds secrets; logging.ts knows it.
 */

import { internal } from './errors';

export type Environment = 'development' | 'staging' | 'production' | 'test';

export interface Config {
  readonly env: Environment;
  readonly port: number;
  readonly jwtSecret: string;
  /** Absent until the key is provisioned. Receipt extraction stays disabled. */
  readonly anthropicApiKey: string | undefined;
  readonly resendApiKey: string | undefined;
  readonly firebaseStorageBucket: string | undefined;
  readonly isProduction: boolean;
}

function readEnvironment(raw: string | undefined): Environment {
  switch (raw) {
    case 'production':
      return 'production';
    case 'staging':
      return 'staging';
    case 'test':
      return 'test';
    default:
      return 'development';
  }
}

function requireValue(name: string, raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    throw internal(`required configuration ${name} is missing`);
  }
  return raw;
}

function optionalValue(raw: string | undefined): string | undefined {
  return raw === undefined || raw.trim() === '' ? undefined : raw;
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const env = readEnvironment(source['NODE_ENV']);
  const portRaw = source['PORT'];
  const port = portRaw === undefined ? 3000 : Number.parseInt(portRaw, 10);

  if (Number.isNaN(port)) {
    throw internal(`PORT is not a number: ${String(portRaw)}`);
  }

  return {
    env,
    port,
    jwtSecret: requireValue('JWT_SECRET', source['JWT_SECRET']),
    anthropicApiKey: optionalValue(source['ANTHROPIC_API_KEY']),
    resendApiKey: optionalValue(source['RESEND_API_KEY']),
    firebaseStorageBucket: optionalValue(source['FIREBASE_STORAGE_BUCKET']),
    isProduction: env === 'production',
  };
}

/** True when receipt extraction can run at all. Phase 4 depends on it. */
export const extractionAvailable = (config: Config): boolean =>
  config.anthropicApiKey !== undefined;

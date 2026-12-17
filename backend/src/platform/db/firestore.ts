/**
 * The Firestore handle.
 *
 * This is the only module in src/ that touches firebase-admin. Everything
 * above it receives a FirestoreLike, which is why the tenant isolation tests
 * run with a fake and need no credential, no emulator and no network.
 *
 * Initialisation is lazy on purpose. Importing this file must not require a
 * service account: the test suite imports the repository layer, and the
 * credential is not present in CI.
 *
 * Credential loading deliberately mirrors server.js, including its tolerance
 * for a FIREBASE_SERVICE_ACCOUNT whose private_key has real newlines in it.
 * That workaround exists because it was needed, so it is preserved rather
 * than cleaned up.
 */

import type * as FirebaseAdmin from 'firebase-admin';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { internal } from '../errors';
import type { FirestoreLike } from './types';

interface ServiceAccountShape {
  project_id: string;
  private_key?: string;
  [key: string]: unknown;
}

const parseServiceAccount = (raw: string): ServiceAccountShape => {
  try {
    return JSON.parse(raw) as ServiceAccountShape;
  } catch {
    const normalized = raw.replace(
      /("private_key"\s*:\s*")([\s\S]*?)(")/,
      (_match, prefix: string, key: string, suffix: string) =>
        prefix + key.replace(/\r?\n/g, '\\n') + suffix,
    );
    return JSON.parse(normalized) as ServiceAccountShape;
  }
};

export function loadServiceAccount(
  serviceAccountPath = path.join(__dirname, '..', '..', '..', 'firebase-service-account.json'),
  env: NodeJS.ProcessEnv = process.env,
): ServiceAccountShape {
  const raw = env['FIREBASE_SERVICE_ACCOUNT'];

  if (raw !== undefined && raw.trim() !== '') {
    try {
      return withRealNewlines(parseServiceAccount(raw));
    } catch (cause) {
      if (!fs.existsSync(serviceAccountPath)) {
        throw internal('FIREBASE_SERVICE_ACCOUNT is not valid JSON and no local file exists', cause);
      }
    }
  }

  if (fs.existsSync(serviceAccountPath)) {
    return withRealNewlines(
      JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8')) as ServiceAccountShape,
    );
  }

  throw internal('Set FIREBASE_SERVICE_ACCOUNT or add backend/firebase-service-account.json');
}

function withRealNewlines(account: ServiceAccountShape): ServiceAccountShape {
  if (typeof account.private_key === 'string') {
    return { ...account, private_key: account.private_key.replace(/\\n/g, '\n') };
  }
  return account;
}

let cached: FirestoreLike | undefined;

/**
 * The shared Firestore handle. Call this from a repository constructor, never
 * from a route handler or a service.
 */
export function getFirestore(): FirestoreLike {
  if (cached !== undefined) return cached;

  // Required lazily so that importing this module stays free of side effects.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const admin = require('firebase-admin') as typeof FirebaseAdmin;

  if (admin.apps.length === 0) {
    const account = loadServiceAccount();
    admin.initializeApp({
      credential: admin.credential.cert(account as FirebaseAdmin.ServiceAccount),
    });
  }

  cached = admin.firestore() as unknown as FirestoreLike;
  return cached;
}

/** Test seam. Resets the memoised handle. */
export function resetFirestoreForTests(): void {
  cached = undefined;
}

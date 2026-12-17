/**
 * The single authorization entry point.
 *
 * Today access control is a convention: every handler in server.js is
 * expected to call requireAuth and then the right ownership helper, and
 * requireAuth only verifies a JWT. It checks no role and no tenant. Nothing
 * fails if a handler forgets, which is the real problem: the guard is
 * invisible by omission.
 *
 * Here the guard is a value. A handler states the permission it needs and
 * the resource it touches, and authorize() either returns or throws. It
 * performs two checks that are easy to conflate and must not be:
 *
 *   1. Does this role hold this permission?
 *   2. Does this resource belong to this principal's business?
 *
 * Check 2 is not a fallback for check 1. A business owner holds every
 * permission and still may not read another business's invoice.
 */

import { forbidden, tenantViolation, unauthenticated } from '../errors';
import type { Permission } from './roles';
import { roleHas, type Role } from './roles';

/** Who is asking. Built by the authentication layer, never by a handler. */
export interface Principal {
  readonly user_id: string;
  readonly business_id: string;
  readonly role: Role;
  /** True when the session came from a crew join code on a trusted device. */
  readonly via_device?: boolean;
}

/** What is being touched. Any stored record carries its owning business. */
export interface TenantResource {
  readonly business_id: string;
}

export const isPrincipal = (value: unknown): value is Principal => {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['user_id'] === 'string' &&
    typeof candidate['business_id'] === 'string' &&
    typeof candidate['role'] === 'string'
  );
};

/**
 * Throws unless the principal holds the permission. When a resource is given,
 * also throws unless it belongs to the principal's business.
 */
export function authorize(
  principal: Principal | null | undefined,
  permission: Permission,
  resource?: TenantResource,
): asserts principal is Principal {
  if (!principal) {
    throw unauthenticated('authorize called without a principal', { permission });
  }

  if (!roleHas(principal.role, permission)) {
    throw forbidden(`role ${principal.role} lacks ${permission}`, {
      role: principal.role,
      permission,
      user_id: principal.user_id,
    });
  }

  if (resource !== undefined && resource.business_id !== principal.business_id) {
    throw tenantViolation(`cross tenant access to ${permission}`, {
      permission,
      principal_business_id: principal.business_id,
      resource_business_id: resource.business_id,
      user_id: principal.user_id,
    });
  }
}

/** Non-throwing form, for deciding what to render rather than what to allow. */
export function can(
  principal: Principal | null | undefined,
  permission: Permission,
  resource?: TenantResource,
): boolean {
  try {
    authorize(principal, permission, resource);
    return true;
  } catch {
    return false;
  }
}

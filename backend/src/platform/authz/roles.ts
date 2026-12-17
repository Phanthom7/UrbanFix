/**
 * The role matrix. This file is the whole answer to "who may do what".
 *
 * It is data, not code, so the boundaries can be read in one screen and
 * asserted in tests. Section 6 of docs/SYSTEM-DESIGN.md is the prose version
 * and this table is the authority.
 *
 * Three of these permissions exist only to make decision A8 explicit. Tax
 * treatment can be set at three levels and the levels do NOT share a scope,
 * so they are three separately named permissions rather than one
 * `tax:write`. Collapsing them would silently hand a job-level admin the
 * power to change every future job's default.
 */

export const ROLES = ['owner', 'admin', 'crew'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  // Business and people
  'business:read',
  'business:write',
  'user:read',
  'user:write',
  'join_code:issue',

  // Jobs and clients
  'job:read',
  'job:write',
  'client:read',
  'client:write',

  // Receipts: crew may add, only office may decide what they mean
  'receipt:read',
  'receipt:upload',
  'receipt:edit_extraction',
  'receipt:delete',

  // Billable selection, phase 4
  'billable:read',
  'billable:write',

  // Tax configuration, decision A8. Three scopes, deliberately not one.
  'tax:business_defaults:write',
  'tax:job_override:write',
  'tax:line_override:write',

  // Invoices, phases 6 and 7
  'invoice:read',
  'invoice:draft',
  'invoice:finalize',
  'invoice:void',
  'invoice:send',

  // Hours, phases 8 and 9
  'hours:log_own',
  'hours:read_own',
  'hours:read_all',
  'hours:approve',
  'pay_rate:read',
  'pay_rate:write',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/**
 * Owner is every permission. Admin is the office without the keys to the
 * business itself. Crew is a phone: log your own time, add receipts, see
 * nothing financial.
 */
const ADMIN_PERMISSIONS: readonly Permission[] = [
  'business:read',
  'user:read',
  'user:write',
  'join_code:issue',
  'job:read',
  'job:write',
  'client:read',
  'client:write',
  'receipt:read',
  'receipt:upload',
  'receipt:edit_extraction',
  'receipt:delete',
  'billable:read',
  'billable:write',
  'tax:job_override:write',
  'tax:line_override:write',
  'invoice:read',
  'invoice:draft',
  'invoice:finalize',
  'invoice:void',
  'invoice:send',
  'hours:log_own',
  'hours:read_own',
  'hours:read_all',
  'hours:approve',
  'pay_rate:read',
];

const CREW_PERMISSIONS: readonly Permission[] = [
  'job:read',
  'receipt:upload',
  'hours:log_own',
  'hours:read_own',
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  owner: PERMISSIONS,
  admin: ADMIN_PERMISSIONS,
  crew: CREW_PERMISSIONS,
};

/**
 * Permissions no role but owner holds. Named here so a test can assert the
 * boundary directly instead of inferring it from the matrix.
 */
export const OWNER_ONLY: readonly Permission[] = [
  'business:write',
  'tax:business_defaults:write',
  'pay_rate:write',
];

export const isRole = (value: unknown): value is Role =>
  typeof value === 'string' && (ROLES as readonly string[]).includes(value);

export const roleHas = (role: Role, permission: Permission): boolean =>
  ROLE_PERMISSIONS[role].includes(permission);

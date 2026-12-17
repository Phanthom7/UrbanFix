import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAppError } from '../errors';
import { authorize, can, type Principal } from './authorize';
import { OWNER_ONLY, PERMISSIONS, ROLE_PERMISSIONS, roleHas, type Permission, type Role } from './roles';

const principal = (role: Role, business_id = 'business-acme'): Principal => ({
  user_id: `user-${role}`,
  business_id,
  role,
});

describe('role matrix', () => {
  it('gives the owner every permission', () => {
    for (const permission of PERMISSIONS) {
      assert.ok(roleHas('owner', permission), `owner should hold ${permission}`);
    }
  });

  it('holds no permission that is not declared', () => {
    for (const role of Object.keys(ROLE_PERMISSIONS) as Role[]) {
      for (const permission of ROLE_PERMISSIONS[role]) {
        assert.ok(
          (PERMISSIONS as readonly string[]).includes(permission),
          `${role} holds undeclared permission ${permission}`,
        );
      }
    }
  });
});

describe('permission boundaries, decision A8', () => {
  it('keeps business-level tax defaults owner only', () => {
    assert.ok(can(principal('owner'), 'tax:business_defaults:write'));
    assert.equal(can(principal('admin'), 'tax:business_defaults:write'), false);
    assert.equal(can(principal('crew'), 'tax:business_defaults:write'), false);
  });

  it('lets an admin override tax on a job and on a line', () => {
    assert.ok(can(principal('admin'), 'tax:job_override:write'));
    assert.ok(can(principal('admin'), 'tax:line_override:write'));
  });

  it('keeps the three tax scopes separate, so no one permission implies another', () => {
    const adminPermissions = ROLE_PERMISSIONS.admin;
    assert.ok(adminPermissions.includes('tax:job_override:write'));
    assert.ok(adminPermissions.includes('tax:line_override:write'));
    assert.equal(adminPermissions.includes('tax:business_defaults:write'), false);
  });

  it('withholds every owner-only permission from both other roles', () => {
    for (const permission of OWNER_ONLY) {
      assert.ok(roleHas('owner', permission), `owner should hold ${permission}`);
      assert.equal(roleHas('admin', permission), false, `admin must not hold ${permission}`);
      assert.equal(roleHas('crew', permission), false, `crew must not hold ${permission}`);
    }
  });

  it('declares OWNER_ONLY exactly, so the list cannot drift from the matrix', () => {
    const derived = PERMISSIONS.filter(
      (permission) => !roleHas('admin', permission) && !roleHas('crew', permission),
    );
    assert.deepEqual([...derived].sort(), [...OWNER_ONLY].sort());
  });
});

describe('crew boundaries', () => {
  const crewMustNotHave: Permission[] = [
    'invoice:read',
    'invoice:draft',
    'invoice:finalize',
    'invoice:send',
    'billable:read',
    'billable:write',
    'hours:approve',
    'hours:read_all',
    'pay_rate:read',
    'pay_rate:write',
    'receipt:edit_extraction',
    'receipt:delete',
    'client:read',
    'user:write',
  ];

  it('keeps every financial surface away from crew', () => {
    for (const permission of crewMustNotHave) {
      assert.equal(roleHas('crew', permission), false, `crew must not hold ${permission}`);
    }
  });

  it('lets crew do the two things the phone is for', () => {
    assert.ok(roleHas('crew', 'receipt:upload'));
    assert.ok(roleHas('crew', 'hours:log_own'));
  });

  it('lets crew read their own hours but not everyone else', () => {
    assert.ok(roleHas('crew', 'hours:read_own'));
    assert.equal(roleHas('crew', 'hours:read_all'), false);
  });
});

describe('authorize', () => {
  it('throws unauthenticated without a principal', () => {
    assert.throws(() => authorize(null, 'job:read'), (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.kind, 'unauthenticated');
      assert.equal(error.status, 401);
      return true;
    });
  });

  it('throws forbidden when the role lacks the permission', () => {
    assert.throws(() => authorize(principal('crew'), 'invoice:finalize'), (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.kind, 'forbidden');
      assert.equal(error.status, 403);
      return true;
    });
  });

  it('passes when the role holds the permission and the tenant matches', () => {
    assert.doesNotThrow(() =>
      authorize(principal('admin'), 'invoice:finalize', { business_id: 'business-acme' }),
    );
  });

  it('refuses a cross-tenant resource even for an owner holding the permission', () => {
    assert.throws(
      () => authorize(principal('owner'), 'invoice:read', { business_id: 'business-rival' }),
      (error: unknown) => {
        assert.ok(isAppError(error));
        assert.equal(error.kind, 'tenant_violation');
        assert.equal(error.status, 404);
        return true;
      },
    );
  });

  it('checks the permission before the tenant, so a probe learns nothing extra', () => {
    assert.throws(
      () => authorize(principal('crew'), 'invoice:read', { business_id: 'business-rival' }),
      (error: unknown) => {
        assert.ok(isAppError(error));
        assert.equal(error.kind, 'forbidden');
        return true;
      },
    );
  });

  it('never reports internal detail in the client message', () => {
    try {
      authorize(principal('owner'), 'invoice:read', { business_id: 'business-rival' });
      assert.fail('expected a throw');
    } catch (error) {
      assert.ok(isAppError(error));
      assert.equal(error.clientMessage, 'Not found.');
      assert.equal(error.clientMessage.includes('business-rival'), false);
    }
  });
});

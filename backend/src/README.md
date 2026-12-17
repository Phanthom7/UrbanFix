# `backend/src` — the new code

Everything here is TypeScript under `strict`, built to `dist/` by `npm run
build`. The JavaScript in `../server.js` and `../lib/` keeps running
untouched. Both are live at the same time on purpose: see decision A1 and
section 1.1 of `docs/SYSTEM-DESIGN.md`.

## Layering

Dependencies point one way only. Nothing below reaches back up.

```
route handler  ->  policy (authz)  ->  service  ->  repository  ->  Firestore
```

A route handler reads the request and nothing else. Authorization is a call,
not a habit. Services hold the rules. Repositories are the only code that
knows Firestore exists.

## What is here after phase 1

| Path | What it does |
| --- | --- |
| `platform/config.ts` | Environment, validated at boot. A missing `JWT_SECRET` stops the process rather than signing a token with `undefined`. |
| `platform/errors.ts` | The error taxonomy. A handler throws a kind; one translator picks the status. `tenant_violation` answers 404 so a prober cannot confirm an id exists elsewhere. |
| `platform/logging.ts` | One JSON line per event, with redaction. Error `context` is logged verbatim, so the redaction list is load-bearing. |
| `platform/db/types.ts` | The narrow slice of Firestore the repositories use, declared structurally so tests need no credential. |
| `platform/db/firestore.ts` | The only module that imports `firebase-admin`. Lazy, so importing a repository in a test does not need a service account. |
| `platform/db/tenant-repository.ts` | The tenant base class. Cannot be constructed without a `business_id`. Reads are filtered by it, writes stamp it, and a patch can never move a record to another business. |
| `platform/db/fake-firestore.ts` | In-memory double. Tenant isolation is tested as logic, not as infrastructure. |
| `platform/authz/roles.ts` | The role matrix as data. Three separately named tax permissions, because decision A8 gives the three levels different scopes. |
| `platform/authz/authorize.ts` | `authorize()` and `can()`. Checks the permission, then the tenant. The second is not a fallback for the first. |

## Two things that are easy to get wrong

**Tenant isolation is not a Firestore rule.** The Admin SDK bypasses security
rules completely, so rules never see server traffic. The rules file is a
backstop against a future client SDK, not a second layer. The server is the
only guard, which is why the guard is a constructor argument.

**The two taxes are different numbers.** Receipt tax was paid at a register
and is a fact to apportion as cost. Invoice tax is levied and is currently a
stub that throws. They live in separate modules from phase 5 so they cannot be
confused by autocomplete.

## Running it

```
npm run typecheck   # tsc --noEmit
npm run lint        # src/ only
npm test            # builds, then runs platform + receipt engine tests
```

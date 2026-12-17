# AGENTS.md: UrbanFix

## Read first
- `PRODUCT.md` for users, voice and design principles. Mobile and "glove-friendly" are the canonical surface.
- `docs/DATA-SCHEMA.md` for collections and data flow.
- `docs/decisions/` before changing documents, receipts or the bill.
- `docs/SYSTEM-DESIGN.md` is the approved spec for the contractor back office pivot. Section 8 is the build order and says which phase a piece of work belongs to.

## Commands
- Backend: `cd backend && npm install && npm start` (Express, port 3000, owns every path outside `/app`)
- Web: `cd web && npm install && npm run dev` (Next.js, port 3100, owns `/app` only via `basePath`)
- Tests: `cd backend && npm test` (Node `node:test`; add no new test framework). Builds `src/` first, then runs the compiled platform tests and the original JavaScript receipt engine tests together.
- Types: `cd backend && npm run typecheck`
- Lint: `cd backend && npm run lint` (only `src/`; the legacy JavaScript is not linted)

## Rules
- Two code paths exist during the migration, and which one you are in decides the rule.
  - **Legacy, `backend/server.js` and `backend/lib/`**: every new or changed route uses `requireAuth` and the existing ownership helpers (`getJobForParticipant`, `resolveLeadParties`). The Admin SDK bypasses Firestore rules, so the route is the only guard.
  - **New, `backend/src/`**: TypeScript, and the guard is a value rather than a convention. Call `authorize(principal, permission, resource)` from `src/platform/authz`. Reach Firestore only through a class extending `TenantRepository`, which cannot be constructed without a `business_id`. A lint rule rejects `.collection(` anywhere else, and it is not there to be switched off.
- `/api/legacy/*` is a permanent compatibility boundary, not scaffolding. It rewrites to `/api/*` ahead of every route and logs each use, so a path can be retired on evidence.
- Receipt tax and invoice tax are different numbers. Receipt tax was paid at a register and is a fact; invoice tax is levied and is currently a stub that throws. Never let one stand in for the other.
- Money is integer cents end to end. Convert at the edges only.
- On Vercel, never fire-and-forget async work after sending a response. Await AI calls inside the request.
- Reuse helpers; don't duplicate them (`attachSignedUrls`, `api()`, `uploadViaSignedUrl`, `showToast`, `escHtml`).
- Secrets come from environment variables only. Never commit `.env`, service-account JSON, or recovery codes.
- Copy is plain and human, matching `PRODUCT.md`. No em dashes.
- Ask before deploying, pushing, or changing `vercel.json`.
- `vercel.json` uses the legacy `builds` plus `routes` form. `handle: filesystem` runs before the Express catch-all, which is what lets the Next build under `/app` be served without a route rule of its own. Explicit `routes` disable framework-generated routing, so a Next route that is not statically prerendered needs a route entry adding. Today every page under `/app` is static.

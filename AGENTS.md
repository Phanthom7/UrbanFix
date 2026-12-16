# AGENTS.md: UrbanFix

## Read first
- `PRODUCT.md` for users, voice and design principles. Mobile and "glove-friendly" are the canonical surface.
- `docs/DATA-SCHEMA.md` for collections and data flow.
- `docs/decisions/` before changing documents, receipts or the bill.

## Commands
- Backend: `cd backend && npm install && npm start`
- Tests: `cd backend && npm test` (Node `node:test`; add no new test framework)

## Rules
- Every new or changed route uses `requireAuth` and the existing ownership helpers (`getJobForParticipant`, `resolveLeadParties`). The Admin SDK bypasses Firestore rules, so the route is the only guard.
- Money is integer cents end to end. Convert at the edges only.
- On Vercel, never fire-and-forget async work after sending a response. Await AI calls inside the request.
- Reuse helpers; don't duplicate them (`attachSignedUrls`, `api()`, `uploadViaSignedUrl`, `showToast`, `escHtml`).
- Secrets come from environment variables only. Never commit `.env`, service-account JSON, or recovery codes.
- Copy is plain and human, matching `PRODUCT.md`. No em dashes.
- Ask before deploying, pushing, or changing `vercel.json`.

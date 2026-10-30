# UrbanFix

Two-sided marketplace connecting homeowners with local contractors for home repair: job intake, lead matching, on-platform messaging, scheduling, job pipeline, documents, and an AI-sorted document library with a live itemized bill.

## Stack

| Layer | Tools |
|---|---|
| Frontend | Static HTML pages + vanilla JS + `urbanfix.css` / `animations.css` (no framework, no build step) |
| Backend | Node.js, Express 5, single file `backend/server.js` (~2,500 lines, 53 API routes) |
| Data | Firestore + Firebase Storage via `firebase-admin` (server-side only; the frontend never talks to Firebase directly) |
| Auth | bcrypt passwords, JWT bearer tokens, magic links, password reset, `express-rate-limit` on auth routes |
| Email | Resend (`backend/lib/email.js`) |
| AI | `@anthropic-ai/sdk`: document classification + receipt line-item extraction (`backend/lib/classify-document.js`, `backend/lib/receipts.js`) |
| Hosting | Vercel (`vercel.json`: static assets + `backend/server.js` as a Node function) |
| Tests | Node built-in `node:test` (`backend/test/*.test.js`) |

## Pages

`index.html` (landing), `intake-funnel.html`, `signup.html`, `login.html`, `forgot-password.html`, `reset-password.html`, `homeowner-dashboard.html`, `contractor-dashboard.html`, `project.html`, `project-workspace.html`, `for-contractors.html`, `privacy.html`, `tos.html`, `404.html`.

## API areas (from `backend/server.js`)

auth, leads, messages, contractor notifications, clients, jobs (stage, assignee), appointments, invoices, subscriptions, job documents (upload, process, extraction), bill, projects + milestones, employees + assignments, health check.

## Environment variables

`ANTHROPIC_API_KEY`, `EMAIL_FROM`, `FIREBASE_SERVICE_ACCOUNT`, `FIREBASE_STORAGE_BUCKET`, `FRONTEND_URL`, `JWT_SECRET`, `NODE_ENV`, `PORT`, `RESEND_API_KEY`. The server can also load a local Firebase service-account JSON file (gitignored).

## Setup

```bash
cd backend
npm install
# create backend/.env with the variables above
npm start              # node server.js
npm test               # node --test "test/*.test.js"
```

## Other folders

| Path | What it is |
|---|---|
| `PRODUCT.md` | Users, brand, design principles, accessibility floor |
| `backend/` | Express API, AI document pipeline, tests |
| `assets/` | Images |

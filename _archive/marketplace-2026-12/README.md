# Marketplace pages, archived 16 Dec 2026

Moved here by phase 00 of the contractor back office pivot. Nothing deleted.

| File | What it was |
| --- | --- |
| `intake-funnel.html` | Homeowner job intake funnel, the lead source |
| `homeowner-dashboard.html` | Homeowner view of their jobs |
| `project.html` | Homeowner facing project page, read `jobs` via `getJobForParticipant` |
| `for-contractors.html` | Marketing page pitching the marketplace to contractors |

These were served by `express.static` and `app.get('/:page')` in
`backend/server.js`. Moving the files is enough to retire the URLs: the
page route now falls through to the final 404 handler. No route code was
changed, so nothing in the API broke.

The Express routes that fed them are still live and are retired in phase 2,
when homeowner auth is retired and every surviving route moves behind
`authorize()`. See `docs/SYSTEM-DESIGN.md` section 8.

To restore one: `git mv _archive/marketplace-2026-12/<file> .`

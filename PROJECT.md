# PROJECT: UrbanFix

| Field | Value |
|---|---|
| Status | Active build, feature branch not merged |
| Original path | `~/workspace/urbanfix` |
| Remote | `github.com/Phanthom7/UrbanFix` |
| Current branch | `feat/smart-docs-bill`, 8 commits ahead of `main`. Other local branch: `fix/vercel-static-files` |
| Last commit | 2026-08-19, "docs: implementation plan for smart documents and live bill" |
| Last file activity | 2026-08-26 (`docs/DATA-SCHEMA.md`) |
| Commits | 67 |
| Uncommitted changes | **Yes, untracked only:** `CLAUDE.md`, `docs/DATA-SCHEMA.md`, `from-downloads/`, `graphify-out/` |

## Where things stand

- Commits on the branch implement the smart-documents work: receipt normalizer (cents), consolidation into a bill, combined classify + extract call, auto-sorted folders, live bill tab, tax fix.
- The plan file `docs/superpowers/plans/2026-08-18-receipt-consolidation.md` still shows 0 of 39 checkboxes ticked. The commits suggest most of it is done and the boxes were never updated (inferred, not verified by running tests).

## Risks found during cleanup

- **Credentials in plain files in the original folder:** a Firebase admin SDK key and Vercel recovery codes inside `from-downloads/`, plus `backend/firebase-service-account.json` and `.env` files. None were opened or copied. They are gitignored or untracked, but they sit next to business docs. Consider moving them into a password manager and rotating the Firebase key if it was ever shared.
- Per `docs/DATA-SCHEMA.md`, all access control lives in Express route handlers because the Admin SDK bypasses Firestore rules. A missed ownership check exposes data.
- The original `.git` lists two extra worktrees under `~/.codex/worktrees/` and seven stale Claude worktrees under `.claude/worktrees/` (pointing at an old path, `~/Desktop/Project/Fixr`). The stale ones were not copied. Do not run `git worktree remove` from this copy: the `.codex` entries point at real folders outside it.

## Next steps (suggested, not decided)

1. Run `npm test` on the branch, tick the plan's checkboxes that are done, then merge `feat/smart-docs-bill` into `main`.
2. Commit or ignore `docs/DATA-SCHEMA.md` (useful) and `graphify-out/` (generated).
3. Decide whether `from-downloads/` belongs in this repo or in a business docs folder.
4. Fill in `CLAUDE.md` (currently a one-line placeholder) or point it at `AGENTS.md`.

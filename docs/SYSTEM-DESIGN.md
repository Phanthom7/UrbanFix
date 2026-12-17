# UrbanFix contractor back office

Engineering specification, **rev E**, 16 Dec 2026.
Supersedes rev D, C and B (same day) and rev A (15 Dec 2026). Rev A's decision
record 1 to 27 still holds except where noted; rev B corrected the
architecture; rev C resolved D28 to D31; rev D resolved A1, A2, A3 and A7;
rev E resolves A8 and A9 and adds the two requirements that came with them,
explicit permission boundaries and tax provenance (sections 3.3 and 6).

Two things in rev D are worth reading before the detail:

1. Tax paid at a register and tax levied on an invoice are separate numbers that
   never touch (section 3.1).
2. **Levied tax is stubbed, so the taxability chain is dormant at launch.** The
   per-category defaults, job overrides and line overrides are all built and
   tested, and none of them change a cent until `levied` is enabled. The only
   tax that moves money on day one is pass-through. Section 3.2 says this
   plainly so the feature is not mistaken for working behaviour.

Live version: https://claude.ai/artifact/Catx2pTSyX1f6qmJFJDVGX

---

## 0. What this revision changes, and why rev A was wrong

Rev A settled the product. It got the architecture wrong in six specific ways,
all of which trace back to one mistake: treating extracted receipt data as
invoice-ready.

### 0.1 Receipt data is not billable data

**Rev A:** extraction produced line items, the contractor approved the receipt,
and the items became invoice material lines.

**Why that is wrong:** a receipt is a record of a purchase. An invoice is a
claim for payment. They overlap but are not the same set. A contractor buys
drywall for the job and dog food for himself on one Home Depot trip. Rev A had
no way to express that, and the current code is worse: `consolidateReceipts` in
`backend/lib/receipts.js` sums every line item of every receipt with no filter
at all.

**Rev B:** billable selection is an explicit, separate step between extraction
and invoicing, with its own state. Every purchased item carries a billable
decision and, when excluded, a reason. The receipt is never edited to hide the
exclusion. The dog food stays on the receipt, stays in the packet, and is marked
excluded with its reason visible.

### 0.2 Invoices referenced live records

**Rev A:** `invoice_lines.source_ref` pointed at the time entry or document the
line came from, and totals were computed from current data.

**Why that is wrong:** a finalized invoice is a financial statement. If a rate,
a markup percentage, a tax setting, or a receipt correction changes afterward,
rev A's invoice silently says something different than it said when it was sent.
That is not an audit trail, it is a liability.

**Rev B:** finalizing an invoice writes an immutable snapshot of every input:
line items, rates used, markup basis points, tax treatment, adjustments and
their reasons, and all totals. `source_ref` is kept for traceability but is
never read to compute a total. Regenerating the PDF three years later produces a
byte-identical document.

### 0.3 One generic PDF

**Rev A:** "server-rendered HTML to PDF" and a single `pdf_path`.

**Why that is wrong:** the invoice and the receipt packet are different
documents for different purposes. The invoice is a one-page claim. The packet is
evidence, indexed, one page per receipt, often twenty pages. Collapsing them
means either an invoice buried in receipts or receipts that cannot be produced
on request.

**Rev B:** two documents, generated separately from the same snapshot, delivered
together. The invoice references the packet by receipt index. The packet
reconciles to the invoice's materials total, and both documents state that
reconciliation.

### 0.4 Receipt processing had no states

**Rev A:** `status: pending | approved`.

**Why that is wrong:** extraction is a network call to a third party that costs
money and fails. With two states there is no way to express "tried twice, both
timed out", no retry policy, no queue to drain, and no screen where a contractor
can rescue a receipt the AI could not read. The current code already has four
informal status strings and no attempt counter.

**Rev B:** an explicit state machine with attempt counts, recorded errors, a
bounded retry policy with backoff, and a terminal `needs_review` state that
routes to a manual entry screen. A receipt never disappears and never silently
stalls.

### 0.5 Authorization lived in route handlers

**Rev A:** carried forward the existing rule from `AGENTS.md`: every route uses
`requireAuth` plus ownership helpers, and the route is the only guard. Rev A
added "every query filters by `business_id`" as a convention.

**Why that is wrong:** `requireAuth` in `backend/server.js` only verifies a JWT.
Role and ownership are re-derived by hand in each of 53 handlers. A convention
enforced by memory across 53 places fails on handler 54. Tenant isolation is the
one bug class where a single miss exposes another business's data.

**Rev B:** tenant scoping moves into a repository base class that cannot be
constructed without a business id and injects the filter itself. Raw Firestore
access is not exported outside repositories, and a lint rule enforces that.
Authorization becomes a declarative policy layer with a role matrix and resource
guards, called once per request, with table-driven cross-tenant negative tests.

### 0.6 Repository structure (the part you flagged)

The document you are critiquing is not the one I produced: rev A's Section 08 is
the build order, and rev A contains no repository tree and no agent lanes. Rev B
adds a repository tree for the first time, organized by business domain.

Agent lanes are derived from the domain boundaries at the end of this document,
not the reverse, and they do not open until the platform foundation lands.

### 0.7 Build order priority

**Rev A** put the crew PWA at slice 05, ahead of invoicing.

**Why that is wrong:** the contractor's loop (receipts in, invoice out) is the
product. Crew hours improve it but are not required for it, because the
contractor can enter hours himself, which rev A already specified as a fallback.
Shipping the crew app first means carrying an incomplete money path for weeks.

**Rev B** completes the contractor loop end to end, securely, before the crew
app starts.

---

## 1. Architecture

Modular monolith on Next.js App Router. No microservices, no event bus, no
abstraction without a second caller.

Four layers, with a strict dependency direction. Each layer may only call the
one below it.

```
route handlers (app/api, app/(group)/page)   HTTP, parsing, status codes
        |
policy (platform/authz)                      may this principal do this, to this
        |
services (src/domains/*/ *.service)          business logic, orchestration
        |
repositories (src/domains/*/ *.repository)   data access, tenant-scoped, only
        |                                     place that touches Firestore
   Firestore / Storage
```

Two rules make this enforceable rather than aspirational:

- **Pure calculation never touches I/O.** Everything under
  `src/domains/billing/pricing/` is pure functions over plain objects. No
  Firestore, no clock, no randomness. This is what makes every financial
  calculation independently testable, which you asked for.
- **Adapters are named and isolated.** Claude, Resend, Chromium and Firebase
  Storage each sit behind one file. A failing external service is handled in one
  place per service, not at every call site.

### Domains and their boundaries

| Domain | Owns | May depend on |
| --- | --- | --- |
| `identity` | businesses, users, roles, join codes, trusted devices, sessions | platform |
| `jobs` | jobs, clients, phases, stages | platform, identity |
| `documents` | file storage, folders, content hashing, signed URLs | platform |
| `receipts` | extraction state machine, corrections, billable selection | platform, documents, jobs |
| `time` | timers, entries, offline sync reconciliation, locking | platform, identity, jobs |
| `approvals` | approval state for hours and receipts, bulk operations | platform, time, receipts |
| `billing` | pricing, invoices, rendering, delivery | platform, jobs, approvals |
| `platform` | auth, authz, db, config, logging, errors, queue | nothing |

The direction is acyclic and deliberately one-way: `billing` reads approved
hours and approved billable items, and nothing in `receipts` or `time` knows
that invoices exist. A receipt does not change because it was invoiced; the
invoice records that it consumed the receipt.

`billing` is the only domain split into sub-modules, because four genuinely
different concerns live there:

- `pricing/` pure financial calculation, zero I/O
- `invoices/` lifecycle, numbering, snapshots, state transitions
- `rendering/` templates and PDF production
- `delivery/` tokenized links and email

### Why not `lib/shared`

Rev A inherited `backend/lib/` holding `receipts.js`, `classify-document.js` and
`email.js`: three unrelated things in one folder because there was nowhere else.
Rev B has no `shared` or `utils` folder. Code that looks shared is either
platform (has no business meaning, like money formatting or the Firestore
client) or belongs to a domain. If something genuinely needs to be used by two
domains, it moves to `platform` with a name describing what it is, and that move
is a reviewed decision rather than a default.

### 1.1 Language and coexistence (D28)

TypeScript for all new code. The existing JavaScript backend stays running
throughout, which makes this a strangler migration rather than a rewrite, and
that needs rules or it becomes two half-systems.

**Ownership is exclusive.** Every endpoint is served by exactly one of the two
systems at any moment. There is no period where both answer the same path, and
no endpoint is duplicated "temporarily" for comparison. A path moves in one
commit, with its tests.

**Routing boundary, and it is permanent (A1).** Vercel routes `/api/legacy/*`
to the existing Express app and everything else to Next.js. Migrating an
endpoint means moving its implementation into a route handler and deleting the
Express route in the same change, so during migration the prefix shrinks
monotonically and the remaining surface is always visible in one place.

A1 settled that the prefix is a **compatibility boundary rather than temporary
scaffolding**, which changes what happens at the end. When Express is retired in
phase 12, the prefix does not disappear: it stays as a thin mapping layer
pointing at the current route handlers, so anything still calling an old path
keeps working. Three rules keep that layer from becoming the next mess:

- **It holds no logic.** Every entry is a mapping from an old path to a current
  handler, nothing else. A behavioural difference between an old path and its
  current equivalent is a bug in the mapping, not a feature of it.
- **Each mapping is documented with the date it was added and why.**
- **Adding a new path to it is a decision, not a default.** New work never ships
  behind the legacy prefix.

Usage is logged per legacy path, so a path that is genuinely dead can be
retired on evidence rather than on a guess.

**Shared session, one issuer.** Both systems verify the same JWT with the same
secret during migration. Identity moves first (phase 2) and becomes the only
issuer; Express verifies but never issues after that.

**No shared writes.** A collection is written by one system at a time. Where a
migrating endpoint and a legacy endpoint touch the same collection, the legacy
one becomes read-only first, in its own change.

**Port order follows value, not convenience.** The receipt engine ports first:
`normalize.js` becomes `normalize.ts` with its behaviour unchanged and its
existing `node:test` suite passing before and after, because pure functions over
plain objects convert cleanly and the tests prove it. Nothing else is converted
for tidiness.

**Done when.** Express serves zero routes, `backend/` holds no reachable code,
and it moves to `_archive/` rather than being deleted. The prefix itself remains,
backed by route handlers. Until then `backend/` is maintained, not frozen: a bug
in a route that has not migrated is fixed in place.

TypeScript settings: `strict: true`, `noUncheckedIndexedAccess: true`, and no
`any` in domain code. Validation schemas are the source of runtime truth at
every boundary, with types derived from them rather than declared twice.

---

## 2. Repository tree

```
urbanfix/
├── app/                                   # Next.js App Router, thin
│   ├── (office)/                          # contractor: owner, admin
│   │   ├── jobs/[jobId]/
│   │   │   ├── receipts/                  # review, correct, select billable
│   │   │   ├── hours/                      # approve, edited flags
│   │   │   └── bill/                       # live bill, pre-invoice
│   │   ├── invoices/[invoiceId]/
│   │   ├── crew/
│   │   └── settings/
│   ├── (field)/                           # crew PWA
│   │   ├── clock/
│   │   ├── receipt/
│   │   └── manifest.webmanifest
│   ├── (public)/
│   │   ├── invoice/[token]/                # client view, server-rendered
│   │   ├── privacy/  terms/  login/
│   │   └── page.tsx                        # landing
│   └── api/                                # route handlers only, no logic
│
├── src/
│   ├── domains/
│   │   ├── identity/
│   │   │   ├── identity.service.ts
│   │   │   ├── identity.repository.ts
│   │   │   ├── identity.schema.ts
│   │   │   ├── join-code.ts
│   │   │   └── device-trust.ts
│   │   ├── jobs/
│   │   │   ├── job.service.ts   job.repository.ts   job.schema.ts
│   │   │   ├── client.service.ts   client.repository.ts
│   │   │   └── phase.service.ts   phase.repository.ts
│   │   ├── documents/
│   │   │   ├── document.service.ts   document.repository.ts
│   │   │   ├── storage.adapter.ts          # Firebase Storage
│   │   │   ├── content-hash.ts             # duplicate detection
│   │   │   └── folders.ts
│   │   ├── receipts/
│   │   │   ├── receipt.service.ts
│   │   │   ├── receipt.repository.ts
│   │   │   ├── receipt.schema.ts
│   │   │   ├── extraction/
│   │   │   │   ├── extraction.state.ts     # state machine, pure
│   │   │   │   ├── extractor.adapter.ts    # Claude
│   │   │   │   ├── prompt.ts
│   │   │   │   └── normalize.ts            # ported from lib/receipts.js
│   │   │   ├── billable.ts                 # selection rules, pure
│   │   │   └── duplicate.ts                # pure, given candidates
│   │   ├── time/
│   │   │   ├── time.service.ts   time.repository.ts   time.schema.ts
│   │   │   ├── timer.ts
│   │   │   └── sync.ts                     # idempotent offline reconciliation
│   │   ├── approvals/
│   │   │   ├── approval.service.ts
│   │   │   ├── approval.repository.ts
│   │   │   └── lock.ts                     # financial record locking
│   │   └── billing/
│   │       ├── pricing/                    # PURE. no imports from platform/db
│   │       │   ├── money.ts
│   │       │   ├── labour.ts
│   │       │   ├── materials.ts
│   │       │   ├── markup.ts
│   │       │   ├── tax-passthrough.ts      # paid tax, apportioned, cost
│   │       │   ├── tax-levied.ts           # invoice tax, from job config
│   │       │   ├── taxability.ts           # line, then job, then business
│   │       │   ├── adjustments.ts
│   │       │   ├── totals.ts
│   │       │   └── payments.ts             # balance, partial, refund
│   │       ├── invoices/
│   │       │   ├── invoice.service.ts
│   │       │   ├── invoice.repository.ts
│   │       │   ├── invoice.schema.ts
│   │       │   ├── invoice.state.ts        # pure state machine
│   │       │   ├── numbering.ts            # transactional counter
│   │       │   ├── snapshot.ts             # build immutable snapshot
│   │       │   └── revision.ts             # supersede, void, credit
│   │       ├── rendering/
│   │       │   ├── invoice.template.tsx    # one template, screen and print
│   │       │   ├── packet.template.tsx     # receipt packet
│   │       │   ├── packet.assemble.ts      # deterministic from snapshot
│   │       │   └── pdf.adapter.ts          # Chromium
│   │       └── delivery/
│   │           ├── link.service.ts         # hashed token, expiry, revoke
│   │           ├── email.adapter.ts        # Resend
│   │           └── delivery.repository.ts
│   │
│   └── platform/
│       ├── auth/        session.ts   principal.ts
│       ├── authz/       policy.ts   roles.ts   guards.ts   matrix.ts
│       ├── db/          firestore.ts   tenant-repository.ts   transaction.ts
│       ├── queue/       enqueue.ts   worker.ts   backoff.ts
│       ├── logging/     logger.ts   redact.ts
│       ├── errors/      app-error.ts   handler.ts
│       └── config/      env.ts                   # parsed and validated once
│
├── firebase/
│   ├── firestore.rules                     # default deny
│   ├── storage.rules
│   ├── firestore.indexes.json
│   └── emulators.json
│
├── migrations/
│   ├── 001-archive-marketplace.ts
│   ├── 002-businesses-and-roles.ts
│   └── 003-employees-to-users.ts
│
├── scripts/
│   ├── export-firestore.ts                 # backup
│   ├── restore-firestore.ts                # restore, with a dry run
│   └── seed-dev.ts
│
├── tests/
│   ├── unit/                               # pricing, state machines, pure
│   ├── integration/                        # repositories vs emulator
│   │   └── tenant-isolation/               # cross-tenant negative tests
│   └── e2e/                                # receipt to delivered invoice
│
├── docs/
│   ├── SYSTEM-DESIGN.md                    # this file
│   ├── DATA-SCHEMA.md
│   ├── runbooks/
│   │   ├── restore-from-backup.md
│   │   ├── extraction-outage.md
│   │   └── duplicate-invoice-number.md
│   └── decisions/
│
├── backend/                                # legacy Express, shrinking
│   └── ...                                 # served at /api/legacy/* only
│                                           # maintained, not frozen, until empty
└── _archive/marketplace-2026-12/           # not deleted
```

### Agent lanes, derived from the above

Lanes map onto domain folders. A lane owns its domain directory and that
domain's tests, and nothing else.

| Lane | Owns | Opens after |
| --- | --- | --- |
| A | `platform/`, `identity/`, `firebase/`, `migrations/` | immediately |
| B | `documents/`, `receipts/` | phase 1 complete |
| C | `billing/` | phase 1 complete |
| sequenced | `time/`, `approvals/`, `app/(field)/` | phases 3 and 6 complete |

Cross-lane changes go through schema files, which are treated as contracts: a
lane proposes a schema change, it is reviewed, then both sides move. Worktrees
per lane, as before. Lanes do not open before phase 1 because everything depends
on the platform layer, and parallelism before a foundation exists produces three
incompatible foundations.

---

## 3. Data model

Firestore. Money is integer cents everywhere. `business_id` on every record,
injected by the repository base, never written by a caller.

Changes from rev A are marked **new** or **changed**.

### 3.1 Two taxes, never conflated (D30)

This is the structural consequence of D30 and the easiest thing in the system to
get wrong, because both numbers are called "tax".

**Receipt tax** is a historical fact. The contractor paid it at the register.
It is extracted from the receipt, stored on the receipt, and never recomputed by
anything, ever. When only part of a receipt is billable, a share of that paid
tax passes through to the client as part of material cost. That pass-through is
a cost line, not a tax line.

**Correction, 17 Dec 2026: pro rata is the fallback, not the rule.** Earlier
revisions said the pass-through share is apportioned pro rata against the
billable base. Checked against a real receipt, that rule under-bills, because
real registers tax per line and print the flag.

From the Walmart receipt on invoice INV-1001:

```
REDBULLDRINK   611269002700    3.14 N     not taxed
BODY FIL GAL   076308424570   59.97 X     taxed
HT 5PC HOLE    076812126640    7.86 X     taxed
SUBTOTAL                      70.97
TAX1  7.0000 %                 4.75       7% of 67.83, the X lines only
TOTAL                         75.72
```

The drink is excluded from the bill. It also carried no tax: the `N` flag says
so, and 7% of the two `X` lines is exactly the $4.75 printed. So the billable
share of the paid tax is the whole $4.75, and the billed total is
`67.83 + 4.75 = $72.58`, which is the figure on the invoice.

Pro rata would have apportioned `4.75 × 67.83 / 70.97 = $4.54` and billed
`$72.37`. **21 cents short, on one receipt**, because it spreads tax onto an
item the register never taxed. On a job with a dozen receipts and a few
excluded personal items, that is a systematic under-bill that reconciles
against nothing.

The rule is therefore:

```
1. Receipt states per-line taxability   attribute the paid tax by flag, exactly
2. Receipt states only a tax total      apportion pro rata over the billable base
3. Receipt states no tax                purchased_tax_cents: 0, infer nothing (A7)
```

This needs a field the system does not have yet. `receipt_items` gains
`purchased_taxable` as a tri-state, `true`, `false` or `null` for unknown, and
it is **not** the same field as `taxable`. `purchased_taxable` records what the
register did, which is history. `taxable` decides whether this contractor levies
tax on that line, which is a choice. Collapsing them repeats the exact mistake
this section exists to prevent, one field called "tax" meaning two things.

`normalizeExtraction` currently discards this. Its `line_items` carry
description, quantity, unit price, amount and category, and nothing else, so the
`X` and `N` flags are thrown away at normalization, before billable selection
ever sees them. The extraction schema and the normalizer both have to carry the
flag through. That lands in phase 3, and phase 5 pricing cannot be correct
without it.

**Invoice tax** is tax the contractor levies on this invoice, derived from the
job's tax configuration and each line's taxability. It may legitimately be zero:
South Carolina treats a contractor improving real property as the consumer of
the materials, so nothing is levied and the paid tax rides inside material cost.
In a state that treats the work as a retail sale, it is not zero.

The two are stored in separate fields, computed by separate pure functions, and
printed on separate lines. A single `tax_cents` field anywhere in the billing
path is a bug.

```
receipts.purchased_tax_cents          fact, immutable after review
receipts.billed_tax_passthrough_cents apportioned share of the above, cost
invoices.snapshot.tax_passthrough_cents  sum of the above across receipts
invoices.snapshot.invoice_tax_cents      levied, from job config + line taxability
```

| Field | Lives on | Meaning |
| --- | --- | --- |
| `tax_mode` | business, job | `none` (consumer of materials), `levied` |
| `tax_rate_bps` | job | rate when `levied`, entered by the contractor |
| `tax_jurisdiction` | job | free text, printed on the invoice, not validated |
| `tax_category_defaults` | business | category map, **owner only** (A8) |
| `tax_category_overrides` | job | same shape, owner and admin (A8) |
| `taxable` | receipt_items, invoice_adjustments | per-line levied taxability, owner and admin (A5) |
| `purchased_taxable` | receipt_items | tri-state fact from the receipt's own flag, never edited to change billing |

No tax rate table and no tax engine. The contractor enters the rate for the job
and it is snapshotted onto the invoice at finalization. Looking rates up by
address is a separate product and a compliance liability.

**Taxability resolution (A3).** One pure function,
`resolveTaxability({ line, category, job, business })`, with a precedence list
read top down, first non-null winning:

```
1. line.taxable                            per item or adjustment
2. job.tax_category_overrides[category]    this job, this category
3. business.tax_category_defaults[category] this business, this category
4. job.tax_mode === 'none' ? false : true  blanket fallback
```

It returns a **resolution, not a boolean**. See section 3.3.

The categories are the existing `ITEM_CATEGORIES` enum already in
`backend/lib/receipts.js`, which keeps one list rather than inventing a parallel
one: `Materials`, `Labor`, `Equipment rental`, `Permits & fees`, `Disposal`,
`Other`. Three synthetic keys cover what is not a receipt item: `crew_labour`
for hours, `markup`, and `adjustment`.

`labour_taxable` from rev C is **removed**. It was a special case for one
category, and the category map does the same job without a second mechanism.
Crew hours resolve through the `crew_labour` key.

The override lives on the source record rather than on a draft invoice line,
because there is no draft-lines collection: lines are assembled at finalization
and the snapshot records the resolved taxability of each one, along with which
level of the chain produced it, so an old invoice can be explained without
re-deriving anything.

### 3.2 Levied tax is stubbed, and the chain is dormant (A2)

`tax_mode: 'levied'` exists in the schema, validates, and is rejected at
runtime. This is deliberate and needs stating plainly, because the section above
describes a mechanism that does nothing yet.

- `pricing/tax-levied.ts` exports the real signature and throws a typed
  `UnsupportedTaxModeError`. **It does not return zero.** Returning zero would
  silently produce an invoice that is wrong in a state where tax is owed, which
  is the exact failure the stub exists to prevent.
- The API answers `422` with code `TAX_MODE_UNSUPPORTED` and a message naming
  what is not supported.
- Setting a job or business to `levied` is blocked at the schema boundary with
  the same code, so the state is unreachable rather than reachable and broken.
- The snapshot still records `tax_mode`, so every historical invoice says
  explicitly that nothing was levied rather than leaving it to be inferred.

**What this means in practice at launch.** Every job runs `tax_mode: none`.
Nothing is levied. The category defaults, job overrides and line overrides are
all stored, resolved and unit-tested, and not one of them changes a cent. The
chain is scaffolding with tests, kept because the data model extension point is
the expensive part to add later and the resolution logic is cheap to write now.
The tax that actually moves money on day one is pass-through, which is cost, not
tax levied.

When `levied` is switched on, the work is implementing `tax-levied.ts` and
removing two guards. No migration, no reshaping, no backfill.

### 3.3 Provenance: why this line was treated this way

Recording the source and scope of each effective tax setting changes the shape
of the resolver. `resolveTaxability` returns a resolution rather than a boolean,
so the explanation is produced by the same code path that produces the answer
and cannot drift from it:

```ts
type TaxabilityResolution = {
  taxable: boolean
  source: 'line' | 'job_category' | 'business_category' | 'blanket'
  scope: {
    category: ItemCategory | 'crew_labour' | 'markup' | 'adjustment'
    line_id?: string
    job_id?: string
    business_id?: string
  }
  set_by: string | null      // who set the winning value, null for blanket
  set_at: string | null      // when, null for blanket
  tax_mode: 'none' | 'levied'
  rate_bps: number | null    // null when tax_mode is none
}
```

`set_by` and `set_at` mean the category maps must store more than a boolean, so
a map entry is an object and `null` means unset:

```
tax_category_defaults  { [category]: { taxable, set_by, set_at } | null }
tax_category_overrides { [category]: { taxable, set_by, set_at } | null }
receipt_items          taxable, taxable_set_by, taxable_set_at
```

**Where the resolution is stored and shown.**

- Every snapshot line carries its resolution, so a finalized invoice explains
  itself years later without re-deriving anything from settings that have since
  changed. This is the main reason to record it.
- The office UI shows it per line on demand, phrased as a sentence rather than
  as a field dump: "Taxable because this business taxes Materials by default,
  set by you on 14 Dec" or "Not taxable because this job is set to none".
- The pre-finalization bill view uses the same function, so what a contractor
  sees before finalizing is what gets snapshotted.

**It is not printed on the client invoice.** The invoice states the jurisdiction
and the rate in force, which is what a client needs in order to check the
figure. Which internal setting produced a treatment is operational detail, and
printing "because the business default says so" on a document that goes to a
customer explains nothing to them while exposing how the business is configured.
Assumption A10.

At launch every resolution comes back `source: 'blanket', taxable: false,
tax_mode: 'none'` because of A2 and A9. The provenance is still recorded, and
that is deliberate: the day someone enables `levied`, the invoices issued before
it already say explicitly why they carried no tax, instead of being silent and
needing a reconstruction from a settings history nobody kept.

```
businesses       id, name, plan, markup_default_bps,
                 tax_mode(none|levied), tax_rate_bps_default,
                 tax_category_defaults{category: {taxable,set_by,set_at}|null},
                 logo_path, address, phone, created_at
                 changed: tax mode is a setting, not a constant. Business level
                 exists only so a new job is not blank.

users            business_id, role(owner|admin|crew), name, phone, email,
                 cost_rate_cents, bill_rate_cents, is_active,
                 join_code_hash, trusted_devices[]

clients          business_id, name, phone, email, address, notes

jobs             business_id, client_id, title, address, stage,
                 billing_mode(tm|fixed), fixed_price_cents, markup_bps,
                 tax_mode, tax_rate_bps, tax_jurisdiction,
                 tax_category_overrides{category: {taxable,set_by,set_at}|null},
                 created_at
                 changed: tax configuration is per job, which is the
                 jurisdiction that matters, since the work has an address.
                 labour_taxable removed, it is now the crew_labour category.

phases           business_id, job_id, name, starts_on, ends_on, status, sort

documents        business_id, job_id, phase_id,
                 kind(receipt|permit|contract|photo), folder, storage_path,
                 content_hash, uploaded_by, created_at
                 new: content_hash, for duplicate detection

receipts         business_id, document_id, job_id, phase_id,
                 state, attempts, last_error, extractor_model,
                 extracted_at, reviewed_by, reviewed_at,
                 vendor, purchased_on,
                 purchased_subtotal_cents, purchased_tax_cents,
                 purchased_total_cents,
                 billable_total_cents, billed_tax_passthrough_cents,
                 excluded_total_cents,
                 duplicate_of, packet_index
                 changed: replaces receipt_extractions. Purchased and billable
                 totals are separate stored fields that must reconcile.
                 purchased_tax_cents is immutable after review: it is what was
                 paid, and no invoice calculation may alter it.

receipt_items    business_id, receipt_id, line_no,
                 description, quantity, unit_price_cents, purchased_cents,
                 category,
                 billable(bool), billable_cents, exclusion_reason,
                 taxable(bool|null), taxable_set_by, taxable_set_at,
                 confidence, corrected(bool), corrected_by
                 new: billable defaults to false, never true (D29).
                 taxable null means inherit the chain; set_by and set_at feed
                 provenance (section 3.3).
                 new: the billable decision lives per item. billable_cents may
                 be less than purchased_cents for a split item (half the
                 lumber went to another job).

time_entries     business_id, job_id, phase_id, user_id,
                 started_at, ended_at, source(timer|manual), edited,
                 approved_at, approved_by,
                 cost_rate_cents, bill_rate_cents,
                 client_entry_id, locked_at, locked_by_invoice_id
                 new: locked_at and locked_by_invoice_id

invoices         business_id, job_id, client_id,
                 number_seq, number, state, issued_on, due_on,
                 snapshot, totals,
                 version, supersedes_invoice_id, superseded_by_invoice_id,
                 finalized_at, voided_at, void_reason,
                 invoice_pdf_path, packet_pdf_path, sent_at
                 changed: snapshot is the immutable record. Two PDF paths.
                 new: versioning and supersession.
                 snapshot carries tax_passthrough_cents and invoice_tax_cents
                 separately, plus the tax_mode, tax_rate_bps and
                 tax_jurisdiction in force at finalization, and a full
                 TaxabilityResolution per line, with source, scope, who set the
                 winning value and when. Changing a job's tax settings
                 afterwards cannot alter a finalized invoice, and the invoice
                 can still explain why each line was treated as it was.

invoice_adjustments
                 business_id, invoice_id,
                 kind(discount|credit|retainage|correction),
                 description, reason, amount_cents, taxable(bool|null),
                 created_by
                 new. reason is required, and is printed on the invoice.
                 taxable null means inherit the job.

payments         business_id, invoice_id,
                 kind(payment|refund), amount_cents, method,
                 received_on, reference, note, created_by
                 new. Invoice state is derived from the sum of these, never
                 set by hand.

invoice_links    business_id, invoice_id, token_hash, expires_at,
                 revoked_at, last_four_phone, view_log[]

counters         businesses/{id}/counters/invoice -> seq
```

### Load-bearing notes

- **Purchased versus billable must reconcile.** For every receipt,
  `billable_total_cents + excluded_total_cents == purchased_total_cents`. This
  is asserted in a unit test and checked again at invoice finalization. It is
  the invariant that keeps the packet honest.
- **Tax stays inside the purchased total.** The bug that shipped once already:
  a receipt whose items sum to less than its total. `normalize.ts` carries the
  existing fix forward unchanged, because it works and has tests.
- **Rate fields on `time_entries` are copies taken at creation**, not lookups.
- **`locked_at` makes approved and invoiced entries immutable.** Offline sync
  that targets a locked entry is refused and surfaced, never applied. Rev A's
  "last-write-wins per entry" was correct for pending entries and wrong for
  financially relevant ones. This is the one place last-write-wins was a bug.
- **`number_seq` comes from the counter document inside a Firestore
  transaction.** Outside one, concurrency produces duplicate invoice numbers.
- **An invoice is never edited after finalization.** A correction issues a new
  invoice that supersedes the old one. The old one is marked superseded, not
  rewritten.
- **PDFs are derivable, never authoritative.** Both PDF paths are caches of the
  snapshot. Losing a PDF is a regeneration, not a data loss.

---

## 4. Critical workflows

### 4.1 Receipt lifecycle

```
uploaded ──► queued ──► extracting ──┬──► extracted ──► reviewing ──► reviewed
                 ▲                   │                      │             │
                 └── retry (max 3) ◄─┤                      │             ▼
                     backoff 2s/8s/30s                      │        billable_set
                                     │                      │             │
                                     └─► extraction_failed  │             ▼
                                              │             │          invoiced
                                              ▼             │          (locked)
                                        needs_review ◄──────┘
                                     (manual entry screen)
```

- `extracting` records `attempts` and `last_error` on each failure.
- After three attempts the receipt lands in `needs_review`, which is a real
  screen where the contractor types the figures himself. The document and its
  image are never lost.
- A contractor may force `needs_review` from any state, because sometimes the
  AI is confidently wrong and that is worse than failing.
- `reviewed` means the extracted figures are correct. `billable_set` means the
  billable decision is made. These are separate because they are separate
  judgments, made at different times, often by different people.
- Duplicate detection runs on `content_hash` first, then on a soft key of
  vendor, purchase date and purchased total. A suspected duplicate is flagged
  for a human, never auto-dropped, and `duplicate_of` records the decision.

### 4.2 Billable selection

**Nothing is billable until explicitly selected (D29).** `billable` defaults to
false on every extracted item. There is no per-business setting and no
"everything billable" mode, because a default of true means the failure mode is
billing a client for something you did not mean to, and that failure is
discovered by the client.

The cost of that choice is a tap per item, so the review screen carries
select-all and select-by-category, matching the approvals pattern. A receipt
where nothing was selected is valid and stays out of the invoice; a receipt that
was never reviewed is not the same thing and shows differently.

Per item the contractor may:

- mark billable, in full
- mark billable in part, entering `billable_cents` below `purchased_cents`,
  which requires a reason
- exclude, which requires a reason from a short list plus free text
  (`personal`, `other job`, `returned`, `warranty`, `duplicate`, `not billable`)

The reason appears in the packet next to the item. The excluded amount appears
in the packet index. Neither is hidden, which is the entire point.

**Paid tax is apportioned, not assigned.** This concerns receipt tax only, the
figure the contractor already paid; invoice tax is a separate calculation, see
section 3.1. A receipt states one tax figure for the whole purchase, so when
only part of it is billable that paid tax splits pro rata against the billable
base and passes through as material cost. Worked example: items of $186.84, $52.47,
$238.00 and $54.99 total $532.30, with $37.56 tax and a $569.86 receipt total.
Billing the first two in full, half the studs, and none of the dog food gives a
billable base of $358.31, which is 67.31% of the base, so $25.28 of tax is
billed and $12.28 is excluded. Billed total $383.59, excluded $186.27, and the
two sum to the receipt. This lives in `pricing/tax-passthrough.ts`, separate
from `pricing/tax-levied.ts`, both pure.

Rounding is defined by derivation rather than by a rule, which removes the
failure mode entirely:

```
billed_tax = round(purchased_tax * billable_base / purchased_base)
excluded_tax = purchased_tax - billed_tax        // never rounded separately
```

Computing the excluded side as a remainder means the two always sum to the
stated tax, so an apportioned receipt can never fail the reconciliation
invariant for a rounding reason. Rev B said the remainder cent falls on the
billable side; that was a rule where a derivation does the job, and the figures
in the example are the same either way. See assumption A4.

### 4.3 Hours lifecycle

```
running ──► stopped ──► pending ──► approved ──► locked (by invoice)
                ▲           │
                └─ edited ──┘   (edited flag set, never cleared)
```

Offline entries arrive with `client_entry_id`. Sync is idempotent on that key.
A sync write targeting an entry with `locked_at` set is rejected with a distinct
error, logged, and shown to the crew member as "this day is already invoiced,
ask your contractor", rather than silently discarded or silently applied.

### 4.4 Invoice finalization

One Firestore transaction:

1. Read the counter, increment it, derive `number`.
2. Gather approved hours and billable items for the job.
3. Assert the reconciliation invariant on every receipt involved.
4. Resolve taxability per line: line override, then job, then business.
5. Compute totals through `pricing/`, pure and already unit-tested, keeping
   `tax_passthrough_cents` and `invoice_tax_cents` as separate figures.
6. Write the `snapshot`: every line with its resolved taxability, every rate,
   markup bps, the tax mode, rate and jurisdiction in force, every adjustment
   with its reason, and all totals.
7. Set `locked_at` and `locked_by_invoice_id` on each consumed time entry, and
   mark each consumed receipt `invoiced`.
8. Set state `finalized`.

If the transaction fails, nothing is locked and no number is consumed. PDF
generation happens after, outside the transaction, because a failed render must
not roll back a finalized invoice.

### 4.5 Invoice state and money events

```
draft ──► finalized ──► sent ──┬──► part_paid ──► paid
                               ├──► paid
                               ├──► overdue
                               └──► superseded / voided
```

- `part_paid`, `paid` and `overdue` are **derived** from `payments` and
  `due_on`, not stored as a hand-set field. A single source of truth for "is
  this paid" is the sum of payment rows.
- A refund is a `payments` row with `kind: refund`. The balance arithmetic lives
  in `pricing/payments.ts` and is unit-tested over the awkward cases:
  overpayment, refund exceeding payments, refund on a superseded invoice.
- A revision creates a new invoice with `version + 1` and
  `supersedes_invoice_id` set, and marks the original `superseded`. Payments
  recorded against the original stay attached to the original; the revision
  carries a credit adjustment for them, with its reason printed.
- Voiding requires `void_reason` and is only legal before any payment exists.

---

## 5. Document generation

**Calibrated against the reference, 17 Dec 2026.** A real contractor invoice
and its five-receipt packet, held outside this repository. Every figure on both
documents reconciles, checked line by line. Where the reference and the earlier
derived structure disagree, the reference wins: it is a document that was
actually sent to a paying client.

The parties are not named here, nor anywhere else in this repository. See the
extraction corpus note in section 7.

Four things the reference changed:

- **Three parties, not two.** `FROM`, `BILL TO` and `JOB SITE` are separate
  blocks, and the job site carries the work dates. The earlier structure had
  only business and client, which cannot express a client billed at an office
  for work done at a restaurant.
- **Materials appear twice, at two altitudes, inside the invoice.** Page 1 is a
  vendor roll-up with a single `AMOUNT (INCL. TAX)` column. Page 2 is the full
  itemisation, grouped by vendor, with each vendor's sales tax and total. The
  earlier structure put itemisation only in the packet. A client who wants the
  detail should not have to open a second document.
- **The total goes last, not first.** The earlier structure said state the
  amount due early. The reference puts it bottom right in large type after the
  work is laid out, and that is the convention a contractor's client expects.
- **Labour is grouped by day, not by person.** Columns are `DAY`, `HOURS`,
  `WORKERS`, `CREW HRS`, `AMOUNT`, with the rate stated in a sentence above the
  table. Per-person lines never appear, so crew pay stays out of the client's
  hands by structure. The reference does disclose the hourly rate in that
  sentence, so rate disclosure is a per-invoice option, defaulting to on.

**Visual direction.** Warm off-white paper, not white. A high-contrast
transitional serif for the business name and the grand total, including an
italic within the name, set against a humanist sans for everything else.
Column heads and eyebrows in letterspaced uppercase at small size. One rust
accent, used three times only: the `INVOICE` eyebrow, the italic in the
business name, and the grand total. Table headers sit on a faint warm band,
rows separated by hairlines, with a heavier rule above the total. The exact
families should be matched from the reference file rather than guessed from a
render; what is load-bearing is the pairing and the restraint of the accent.

**Zero is absent, not printed.** The reference carries no markup line and no
levied tax line, because this contractor adds neither. Nothing prints `$0.00`.

### Two documents, one snapshot

Both render from `invoices.snapshot`, through React templates rendered on the
server. The same `invoice.template.tsx` serves the client web view and the PDF,
with print rules in the stylesheet, so screen and paper cannot drift. The
packet has no web view; it is a PDF only.

### The invoice

Reads summary first, detail second.

1. Business identity and the client, invoice number, issue and due date.
2. **Amount due**, stated once and early, with the balance if partial payments
   exist.
3. Labour lines, grouped by phase when phases are in use, qty and rate per line.
4. Material lines at cost, each carrying its packet reference (`R-03`), grouped
   by phase or category.
5. Markup as its own labelled line, with the basis stated.
6. Adjustments, each with its reason printed. An adjustment with no reason
   cannot exist in the data model, so none can appear here without one.
7. Totals, then payments received, then balance.
8. A reconciliation line: materials total equals the billed total of the
   attached packet, with the receipt count.

### The receipt packet

A separate PDF, assembled deterministically from the snapshot so that
regenerating it produces an identical document.

1. **Cover index.** One row per receipt: reference (`R-01`), vendor, purchase
   date, purchased total, billed total, excluded total. The index totals
   reconcile to the invoice's materials figure, and that reconciliation is
   stated on the page.

   The reference packet's index has a single total column, since it was built
   before billable selection existed and every receipt was billed whole. The
   three columns stay: they are the only place a client can see that something
   on a receipt was not charged to them. The reference's own page proves the
   need, since it carries that fact as a hand-written caption, `The $3.14 drink
   on this receipt is not billed`, which is exactly the sentence this system
   should generate rather than ask a contractor to type.
2. **One section per receipt.** The original image at full page width, then the
   extracted item table beside or beneath it, with each item marked billable,
   partly billable, or excluded, and the reason shown for anything not fully
   billable.
3. A receipt that went through `needs_review` is marked as manually entered,
   because a client is entitled to know which figures a human typed.

### Generation and delivery

```
finalize (transaction)
      │
      ├─► render invoice PDF   ──┐
      ├─► assemble packet PDF  ──┤
      │                          ▼
      └──────────────► store both, record paths
                               │
                               ▼
                 create link (hashed token, 30d, revocable)
                               │
                               ▼
                 Resend: email with link, PDFs attached
                               │
                               ▼
                 sent_at recorded, view_log on each open
```

Rendering failure leaves the invoice `finalized` and unsent, with a visible
"documents not generated, retry" state. Email failure leaves it `finalized` with
`sent_at` null and a retry action. Neither failure corrupts the financial
record, because the financial record is the snapshot and both PDFs are caches.

---

## 6. Security

### Centralized, not conventional

**Tenant isolation.** `platform/db/tenant-repository.ts` exposes a base class
constructed with a business id. Every query it builds injects
`where('business_id', '==', businessId)`. `platform/db/firestore.ts` does not
export the raw client outside the `db` module, and an ESLint rule fails any
`db.collection(` outside a `*.repository.ts` file. Removing the filter requires
removing the base class, which a reviewer will see.

**Authorization.** `platform/authz/` holds a declarative role matrix and
resource guards. A route handler calls `authorize(principal, action, resource)`
once and receives a decision. Handlers do not re-derive ownership.

| | owner | admin | crew | link |
| --- | --- | --- | --- | --- |
| business settings, rates | write | read | none | none |
| **tax: business category defaults** | **write** | **read** | none | none |
| **tax: job category overrides** | **write** | **write** | none | none |
| **tax: line taxability override** | **write** | **write** | none | none |
| clients, jobs, phases | write | write | read, assigned only | none |
| receipts: upload | write | write | write, clocked-in job | none |
| receipts: correct, select billable | write | write | none | none |
| hours: own | write | write | write, own only | none |
| hours: others | write | write | none | none |
| approvals | write | write | none | none |
| invoices: draft, finalize, void | write | write | none | none |
| invoices: read | read | read | none | read, one invoice |
| payments | write | write | none | none |
| crew pay summary | read | read | none | none |

Crew never see any rate, their own included, until that is explicitly decided.

**The three tax rows differ on purpose (A8, A5).** An admin may set tax
treatment on a job and on an individual line, but may not change the business
category map. The reasoning is that the business map is standing policy, the
kind of thing an owner decides once with an accountant, while the job override
and the line override are day-to-day work the person doing the invoicing has to
be able to do. An admin who needs the standing policy changed asks the owner;
an admin who needs this receipt treated differently just does it.

This is the one place in the matrix where three adjacent capabilities split
across roles, which makes it the one most likely to be collapsed by mistake
during implementation. Three guards, named separately:

```
tax:business_defaults:write   owner
tax:job_overrides:write       owner, admin
tax:line_override:write       owner, admin
```

They are enforced in `platform/authz/matrix.ts` and asserted individually, with
the admin-denied case on the business map as a **named negative test** rather
than one row of a loop, so deleting it is visible in a diff. The permission
tests run even though the feature is dormant under A2 and A9, because a
permission boundary that was never tested while the feature did nothing is a
permission boundary that fails the day it starts doing something.

**Public invoice access.** The token is stored hashed; a database read cannot
recover a working link. Expiry is 30 days, revocation is immediate, and arrival
requires the client's last four phone digits, rate-limited per token with
lockout, because four digits is ten thousand guesses otherwise.

**Firebase rules, stated honestly.** The Admin SDK bypasses Firestore rules
entirely, which `AGENTS.md` already records correctly. Rules are therefore not a
second check on server traffic and must not be described as one. Rev B ships
`firestore.rules` as **default deny** and Storage rules permitting only
signed-URL access, so that if a client SDK is ever wired up by accident or by a
future feature, it reaches nothing. That is a backstop against future mistakes,
which is worth having, and it is not a complement to server authorization for
traffic that never passes through it.

---

## 7. Testing and reliability

### Tests

- **Unit.** All of `billing/pricing/` (pure, no mocks needed), both state
  machines, `billable.ts`, `duplicate.ts`, `normalize.ts`. Covers rounding,
  markup on a partial-billable receipt, overpayment, refund exceeding payments,
  a receipt whose items do not sum to its total, zero and off markup, fixed
  price with no labour lines. Tax specifically: apportionment summing to the
  stated tax at every billable ratio including 0% and 100%, a receipt with no
  stated tax, `tax_mode: none` producing zero levied tax while still passing
  paid tax through as cost, and the full resolution chain: line, then job
  category, then business category, then blanket. Also asserted: `levied`
  throws `UnsupportedTaxModeError` rather than returning zero, a job cannot be
  saved with `tax_mode: levied`, and a receipt with no stated tax apportions
  nothing rather than inferring a figure from a rate.
- **Provenance.** Every branch of the resolver returns the `source` and `scope`
  that actually produced the value, including the blanket case. One test per
  branch, asserting the explanation and not only the boolean, since a correct
  answer with the wrong reason is a bug that surfaces as a confused contractor.
- **Tax permissions**, as three separately named assertions, with
  admin-denied-on-the-business-map written out rather than generated, so its
  removal shows in a diff.
- **A property test** asserting that for any receipt and any billable
  selection, `billable_total + excluded_total == purchased_total` and
  `billed_tax + excluded_tax == purchased_tax`. These two invariants are the
  spine of the packet and are cheap to test exhaustively.
- **Integration.** Repositories against the Firestore emulator. Numbering under
  forced concurrency must never produce a duplicate. Transaction rollback must
  leave nothing locked.
- **Tenant isolation.** A table-driven negative test per repository: business A
  attempting every operation on business B's records, expecting not-found
  rather than forbidden, so the response does not confirm existence.
- **Authorization.** The matrix above, table-driven, every cell asserted.
- **End to end.** Upload a receipt, extract, correct a field, exclude an item
  with a reason, approve, enter hours, approve, finalize, generate both PDFs,
  open the client link with the wrong last four digits, then the right ones,
  record a partial payment, issue a revision.

Keep `node:test`. `AGENTS.md` says add no new test framework, and the existing
receipt tests pass.

### The extraction corpus (added 17 Dec 2026)

Five real receipts arrived with the reference invoice. They are the bake-off set for D32 and
the fixture source for phase 3, and between them they cover most of what makes
extraction hard:

| Receipt | What it tests |
| --- | --- |
| Amazon | A phone screenshot of an app, **in Spanish**. `Impuestos`, `Total (I.V.A. Incluido)`. Extraction cannot assume English. |
| Lowe's | An order record with **no itemisation at all** and no stated tax, just `$333.67 including tax`. The whole order is one line. A7 in the wild: store zero tax, infer nothing. |
| Walmart | A **photograph of thermal paper** on a metal surface, curled, with glare. Carries the per-line `X` and `N` tax flags, and the excluded personal item. The hardest and most important one. |
| Home Depot | An app screenshot with **no date and no order number**. `purchase_date` must stay nullable, and it already is. |
| Sherwin-Williams | A photograph of a long thermal receipt, angled, small type, custom colour formula lines that are **not** line items. Tests knowing what to ignore. |

Two of five are photographs of thermal paper and three are app screenshots, so
neither mode can be treated as the exception.

**These files are never committed.** They carry a real client's name and
address, a card's last four digits, store and transaction numbers, and the
contractor's own phone number. They stay at `~/Desktop/construction/`, outside
the repository. Fixtures checked into the repo are the **derived JSON only**,
with the client identity and payment details stripped. The repository is on
GitHub; committing the images would publish a customer's data.

### Environments

Three Firebase projects: `urbanfix-dev` (emulator for local work),
`urbanfix-staging`, `urbanfix-prod`. Separate service accounts, separate
Anthropic and Resend keys, no shared credentials. `platform/config/env.ts`
parses and validates every variable once at boot and refuses to start on a
missing one, rather than failing at the first request that needs it.

**Staging is approved (D31)** and has three jobs, which is what justifies the
cost:

1. **Migration rehearsal.** Every migration in `migrations/` runs against
   staging and is verified before it touches production. A migration that has
   only ever run on an empty local emulator has not been tested.
2. **Restore drills.** The only place a restore can be performed without risk,
   quarterly, per the runbook.
3. **Integration tests against real Firestore**, not only the emulator, since
   the emulator and the service differ on transaction contention and index
   behaviour, which is exactly where the invoice counter lives.

Staging data is synthetic, generated by `seed-dev.ts`. Production holds no real
data today, so there is nothing to copy and no sanitisation path to build. If
that changes, copying production into staging needs its own decision, because it
puts client addresses and receipt images in a second place.

### Backup and restore

- Scheduled daily Firestore export to a Cloud Storage bucket, 30-day retention.
- Object versioning on the receipt image bucket, because a lost receipt image
  cannot be reconstructed from anything.
- `scripts/restore-firestore.ts` with a mandatory dry run that reports document
  counts per collection before writing.
- `docs/runbooks/restore-from-backup.md`, exercised once per quarter against
  staging. A restore procedure that has never been run is not a backup strategy.

### Observability

Structured JSON logs with request id, `business_id`, `user_id`, route and
duration. `platform/logging/redact.ts` strips client addresses, phone numbers
and receipt contents, because logs are the easiest place to leak a customer's
home address. Error monitoring on the server with release tagging. Alerts on
extraction failure rate, invoice finalization failures, and queue depth.

### External service failure

| Service | On failure |
| --- | --- |
| Claude | retry 3 with backoff, then `needs_review` and manual entry |
| Resend | invoice stays finalized and unsent, retry action, alert after 3 |
| Chromium | invoice stays finalized, documents regenerate on demand |
| Firebase Storage | upload fails closed, no document record is created |

The pattern is the same throughout: a third party failing never leaves a
financial record half-written.

---

## 8. Build order

Rev A's nine slices are replaced. Phases 1 through 7 are the essential
foundation and the complete contractor loop. Everything after is improvement.

| Phase | Work | Done when |
| --- | --- | --- |
| **0** | Validate and archive. Branch `feat/contractor-os` **from `feat/smart-docs-bill`, never from `main`**: the nine receipt engine commits `f58ce72` through `64ecd97` exist only on the feature branch, so branching from `main` would start the pivot without the engine it is built on. Move the four marketplace pages to `_archive/marketplace-2026-12/`; moving the files retires the URLs on its own, because the `/:page` route falls through to the 404 handler. Marketplace routes stay live until phase 2 retires homeowner auth. Collection export deferred: it needs `firebase-service-account.json`, and there is no real data to lose. | Nothing deleted, tests still pass |
| **1** | Platform foundation. TypeScript toolchain with `strict`, `config`, `logging`, `errors`, `db` with tenant repository base, `authz` with the role matrix, lint rule, emulator, **staging project created**, CI running unit and integration tests and failing on type or lint errors. Legacy routing prefix in place so Express and Next coexist. | A cross-tenant negative test exists and passes, and both systems serve traffic |
| **2** | Identity and tenancy. `businesses`, `users` with roles, join codes, trusted devices. Fold `employees` into `users`. Retire homeowner auth. Migrations 002 and 003. | Every surviving route goes through `authorize()` |
| **3** | Port the receipt engine to TypeScript. `normalize.js` becomes `normalize.ts` and `consolidateReceipts` moves behind repositories, behaviour unchanged, the existing `node:test` suite green before and after. Add the extraction state machine, attempts, backoff and `needs_review`. Delete the Express receipt routes in the same change. | The same tests pass against the ported code, and nothing serves receipts twice |
| **4** | **Billable selection.** Per-item billable decisions, partial amounts, exclusion reasons, duplicate flagging, the reconciliation invariant. | `billable + excluded == purchased` is enforced in code and tested |
| **5** | Billing pricing. All of `pricing/`, pure, fully unit-tested, before any invoice exists. Includes `tax-passthrough` (live), `tax-levied` (stub that throws) and `taxability` (resolution chain, dormant, returning a resolution rather than a boolean) as three separate modules. | Every financial calculation is tested without a database, the two taxes cannot be confused because they are different functions, `levied` fails loudly rather than returning zero, and every resolver branch returns the reason it chose |
| **6** | Invoice lifecycle. Numbering transaction, snapshot, states, adjustments with reasons, payments, revisions, voiding, locking of consumed records. | Finalization is atomic and an invoice cannot be edited after |
| **7** | Document generation and delivery. Invoice template, packet assembly, both PDFs, hashed link with expiry and last-four check, Resend delivery. | A client receives an invoice and a packet that reconcile |
| | **— the contractor loop is complete and secure here —** | |
| **8** | Hours. Timer, manual entry with edited flags, per-entry approval with select-all, crew pay summary and CSV. Contractor enters hours himself at this stage. | Hours reach an invoice as labour lines |
| **9** | Crew PWA. Serwist, installable, camera upload, IndexedDB queue, idempotent sync, locked-entry refusal surfaced. | Tested in airplane mode, not on a laptop |
| **10** | Public shell. Landing, login, rewritten privacy and terms. | |
| **11** | Backup drill, restore rehearsal on staging, runbooks exercised. | A restore has actually been performed |
| **12** | Retire Express. Last route migrated, `backend/` moved to `_archive/`. The `/api/legacy/*` prefix stays as a compatibility boundary, now a documented mapping layer onto current handlers, with per-path usage logging. | Express serves zero routes and every legacy path still answers |
| later | Payments collection, cost categories, location capture, SMS codes, receipt intake inbox, payroll integration. | |

Agent lanes open at phase 2, not before.

---

## 9. Decisions resolved, and what is still assumed

### Resolved 16 Dec 2026

- **D28 TypeScript: approved.** All new code in TypeScript. Receipt engine ports
  first with behaviour and tests preserved. The JavaScript backend stays
  operational throughout. Mechanics in section 1.1.
- **D29 Billable default: nothing billable until selected.** No per-business
  setting, no "everything billable" mode. Section 4.2.
- **D30 Tax: per job, with line-level exceptions.** Job sets the jurisdiction and
  configuration; lines may override. Receipt tax is preserved independently of
  invoice tax. Section 3.1 is the consequence and is the part most likely to be
  implemented wrongly.
- **D31 Staging: approved.** Separate Firebase project for integration tests,
  migration rehearsal, and restore drills. Section 7.
- **D32 Extraction model: open weights locally for development, Claude at
  ship.** Receipt extraction goes behind a provider port with two adapters.
  Development and manual testing run a local vision model through Ollama, so
  the work is not blocked on a paid key and real receipts never leave the
  machine. Shipping switches the adapter by configuration, not by editing
  extraction code. Two consequences that are easy to miss:

  - **Automated tests never call a model, local or remote.** A test that
    invokes an LLM is slow, non-deterministic and cannot run in CI. Unit tests
    run against recorded fixtures through the port. The live model is exercised
    by a manual script, outside `npm test`.
  - **PDFs need rasterising for the local adapter.** Claude accepts a PDF as a
    document block. A local vision model accepts images only, so the Ollama
    adapter converts PDF pages to PNG first. The Anthropic adapter keeps
    sending the PDF as-is. The port hides the difference; the adapters do not
    pretend it is absent.

### Assumptions resolved 16 Dec 2026

- **A1 Legacy prefix: keep it as a compatibility boundary.** Not temporary
  scaffolding. It survives phase 12 as a documented mapping layer with no logic
  and per-path usage logging. Section 1.1.
- **A2 Levied tax: stub with an explicit unsupported error**, preserving the
  data model extension point. It throws rather than returning zero. Section 3.2.
- **A3 Per-category tax defaults: yes**, configurable at business level, with
  job-level and line-level overrides. Reuses the existing `ITEM_CATEGORIES`
  enum plus three synthetic keys. `labour_taxable` is removed in favour of it.
  Section 3.1.
- **A7 Missing receipt tax: `purchased_tax_cents: 0`.** Never infer tax the
  receipt does not state. Asserted in a test.

### Accepted without objection

Raised in rev C, not contested, now treated as settled. Say the word if any
should change.

- **A4** Excluded tax is derived as the remainder, so the two sides always sum
  to the receipt.
- **A5** Owner and admin may both override taxability.
- **A6** CI fails on any type error, lint error, or failing test, no override
  flag.

### Resolved in rev E

- **A8 Category map permissions.** Business-level defaults owner only; per-job
  overrides owner and admin; line-level overrides owner and admin, as A5 had it.
  Three separately named guards, deliberately different scopes. Section 6.
- **A9 Initial map: empty.** Every category null. No South Carolina seeding and
  no rules for any other state. The blanket fallback applies until a business
  configures its own map.

Both came with requirements rather than just answers: permission boundaries
made explicit in the authorization rules and tested (section 6), and the source
and scope of every effective tax setting recorded so a treatment can be
explained (section 3.3).

### Still assumed, needs approval

- **A10 Provenance is internal.** The resolution is stored on every snapshot
  line and shown in the office UI, and is **not** printed on the client invoice,
  which states only the jurisdiction and the rate in force. A client needs those
  two to check the figure; which internal setting produced the treatment
  explains nothing to them and exposes how the business is configured. Say if
  you want it on the client document anyway.

---

## 10. What was preserved

Not rewritten, because it works:

- `normalize.ts`, carried over from `backend/lib/receipts.js` including the tax
  fix, with its tests.
- The signed-URL upload path and `attachSignedUrls`.
- Document folder auto-sorting and `classify-document.js`.
- Money as integer cents end to end, converted at the edges only.
- `node:test` as the only test framework.
- The rule that no async work is fired and forgotten after a response on Vercel.
- The JavaScript backend itself, running and maintained until phase 12, then
  archived rather than deleted.

Nothing above is rewritten to fit the revised architecture. Where working code
and the new structure disagree, the code moves location and keeps behaviour, and
its tests are the proof.

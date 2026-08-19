# Smart Documents + Live Bill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every file uploaded to a project workspace is automatically sorted by AI into folders (Receipts, Plans, Photos, Permits, Other) in the Documents tab, receipts get their line items extracted in the same AI call, and a new Bill tab shows a live itemized bill both the contractor and homeowner always see.

**Architecture:** Uploads keep the existing signed-URL flow (`job_documents`). After an upload completes, the frontend calls a new `process` endpoint: one Claude call classifies the file AND extracts receipt line items if it is a receipt (results land in a `receipt_extractions` collection, doc id = document id). The Documents tab renders grouped folders instead of a flat list. The Bill tab is computed live on request by pure JS arithmetic over all extracted receipts (no snapshot, no publish step); the contractor can correct any receipt's line items and the bill recomputes. Unprocessed documents (old uploads, interrupted sessions) get classified lazily when anyone opens the Documents tab.

**Tech Stack:** Node/Express (`backend/server.js`), Firestore + Firebase Storage (firebase-admin), `@anthropic-ai/sdk` (new dependency), Node built-in test runner (`node:test`), vanilla JS frontend in `project-workspace.html`.

## Global Constraints

- Claude model ID is exactly `claude-opus-5`. Never append a date suffix, never substitute another model.
- All money is stored and computed as **integer cents**. The model outputs dollars; `normalizeExtraction` converts. Frontend formats for display.
- Roles from `getJobForParticipant`: `contractor` and `homeowner`. Both can upload and both can trigger `process` (classification is neutral). Only the contractor can edit extractions. The bill is visible to both, always (live, no publish step, per product decision 2026-08-18).
- Auto-scan is on for every upload (per product decision 2026-08-18): classification and receipt extraction happen in ONE Claude call per file.
- Reuse existing helpers, do not reimplement: `requireAuth`, `getJobForParticipant`, `attachSignedUrls`, `bucket`, `db`, `admin` (backend); `api()`, `uploadViaSignedUrl`, `showToast`, `escHtml`, `isTooBig`, `project`, `projectId` (frontend).
- Never use em dashes in any copy, comments, or docs you write.
- UI copy is plain and human ("Sorting…", "Fix items"), matching the UrbanFix voice in PRODUCT.md. Assume USD.
- Document types (exact strings, classifier enum + storage): `Photo`, `Plan`, `Receipt`, `Permit`, `Other`. Legacy `Invoice` docs are grouped with Receipts in the UI and treated as receipts.
- Item categories (exact strings, schema enum + storage + UI): `Materials`, `Labor`, `Equipment rental`, `Permits & fees`, `Disposal`, `Other`.
- Files the vision model can read: `application/pdf`, `image/jpeg`, `image/png`, `image/gif`, `image/webp`. Anything else is classified by fallback rule (image mime -> Photo, else Other) with no AI call.
- Existing constants apply: `MAX_DOC_BYTES` (15 MB). `DOC_CATEGORIES` in `server.js` gains `'Plan'`.
- Tests use Node's built-in `node:test` runner (Node 18+), no new test framework.
- Serverless caveat: never fire-and-forget AI work after a response on Vercel. The AI call runs inside the `process` request, which the frontend awaits.
- Run backend commands from `/Users/Vishnu/workspace/urbanfix/backend`; git commands from the repo root `/Users/Vishnu/workspace/urbanfix`.

---

### Task 1: Extraction normalizer (`normalizeExtraction`)

Pure function that validates/cleans the model's raw receipt data and converts dollars to cents. Single validation path for both AI output and contractor edits (DRY).

**Files:**
- Create: `backend/lib/receipts.js`
- Create: `backend/test/receipts.test.js`
- Modify: `backend/package.json` (test script)

**Interfaces:**
- Consumes: nothing (pure module).
- Produces: `normalizeExtraction(raw) -> {vendor, purchase_date, currency, subtotal_cents, tax_cents, total_cents, line_items: [{description, quantity, unit_price_cents, amount_cents, category}]}`. `raw` must carry `is_receipt: true` plus dollar fields. Throws `Error('not_a_receipt')`, `Error('no_line_items')`, or `Error('empty_extraction')`. Also exports `ITEM_CATEGORIES` (string array). Tasks 3, 4 consume both.

- [ ] **Step 1: Add the test script to `backend/package.json`**

Replace the `"test"` script line:

```json
"test": "node --test test/"
```

- [ ] **Step 2: Write the failing tests**

Create `backend/test/receipts.test.js`:

```js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeExtraction } = require('../lib/receipts');

test('normalizeExtraction rejects non-receipts', () => {
    assert.throws(() => normalizeExtraction({ is_receipt: false, line_items: [] }), /not_a_receipt/);
    assert.throws(() => normalizeExtraction(null), /empty_extraction/);
});

test('normalizeExtraction converts dollars to integer cents', () => {
    const out = normalizeExtraction({
        is_receipt: true,
        vendor: '  Lowes  ',
        purchase_date: '2026-08-10',
        subtotal: 100.10,
        tax: 7.01,
        total: 107.11,
        line_items: [
            { description: '2x4 lumber', quantity: 10, unit_price: 5.005, amount: 50.05, category: 'Materials' },
            { description: 'Dump fee', quantity: null, unit_price: null, amount: 50.05, category: 'Disposal' },
        ],
    });
    assert.equal(out.vendor, 'Lowes');
    assert.equal(out.purchase_date, '2026-08-10');
    assert.equal(out.currency, 'USD');
    assert.equal(out.subtotal_cents, 10010);
    assert.equal(out.tax_cents, 701);
    assert.equal(out.total_cents, 10711);
    assert.equal(out.line_items.length, 2);
    assert.equal(out.line_items[0].amount_cents, 5005);
    assert.equal(out.line_items[0].unit_price_cents, 501);
    assert.equal(out.line_items[1].quantity, null);
    assert.equal(out.line_items[1].category, 'Disposal');
});

test('normalizeExtraction fills missing total from line item sum', () => {
    const out = normalizeExtraction({
        is_receipt: true, vendor: null, purchase_date: null,
        subtotal: null, tax: null, total: null,
        line_items: [
            { description: 'Paint', quantity: 2, unit_price: 30, amount: 60, category: 'Materials' },
            { description: 'Brushes', quantity: null, unit_price: null, amount: 12.5, category: 'Materials' },
        ],
    });
    assert.equal(out.total_cents, 7250);
    assert.equal(out.vendor, null);
});

test('normalizeExtraction drops invalid items and unknown categories fall back to Other', () => {
    const out = normalizeExtraction({
        is_receipt: true, vendor: 'X', purchase_date: null,
        subtotal: null, tax: null, total: 20,
        line_items: [
            { description: '', amount: 5, category: 'Materials' },
            { description: 'Valid', quantity: 1, unit_price: 20, amount: 20, category: 'Snacks' },
            { description: 'Negative', quantity: 1, unit_price: -3, amount: -3, category: 'Materials' },
        ],
    });
    assert.equal(out.line_items.length, 1);
    assert.equal(out.line_items[0].category, 'Other');
});

test('normalizeExtraction throws when no usable line items remain', () => {
    assert.throws(() => normalizeExtraction({
        is_receipt: true, vendor: 'X', purchase_date: null,
        subtotal: null, tax: null, total: 20, line_items: [],
    }), /no_line_items/);
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm test`
Expected: FAIL with `Cannot find module '../lib/receipts'`

- [ ] **Step 4: Write the implementation**

Create `backend/lib/receipts.js`:

```js
'use strict';

// Categories a receipt line item can land in. Shared by the extraction
// schema (enum), storage, and the workspace UI.
const ITEM_CATEGORIES = ['Materials', 'Labor', 'Equipment rental', 'Permits & fees', 'Disposal', 'Other'];

function toCents(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.round(value * 100);
}

// Validates raw receipt data (dollars) and returns the canonical stored
// shape (integer cents). Used for both AI output and contractor edits.
function normalizeExtraction(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('empty_extraction');
    if (raw.is_receipt !== true) throw new Error('not_a_receipt');

    const items = (Array.isArray(raw.line_items) ? raw.line_items : [])
        .filter(it => it
            && typeof it.description === 'string' && it.description.trim()
            && typeof it.amount === 'number' && Number.isFinite(it.amount) && it.amount >= 0)
        .map(it => ({
            description: it.description.trim().slice(0, 200),
            quantity: (typeof it.quantity === 'number' && Number.isFinite(it.quantity) && it.quantity > 0)
                ? it.quantity : null,
            unit_price_cents: toCents(it.unit_price),
            amount_cents: toCents(it.amount),
            category: ITEM_CATEGORIES.includes(it.category) ? it.category : 'Other',
        }));

    if (!items.length) throw new Error('no_line_items');

    const itemSum = items.reduce((sum, it) => sum + it.amount_cents, 0);
    const total = toCents(raw.total);

    return {
        vendor: (typeof raw.vendor === 'string' && raw.vendor.trim())
            ? raw.vendor.trim().slice(0, 120) : null,
        purchase_date: (typeof raw.purchase_date === 'string' && raw.purchase_date.trim())
            ? raw.purchase_date.trim().slice(0, 40) : null,
        currency: 'USD',
        subtotal_cents: toCents(raw.subtotal),
        tax_cents: toCents(raw.tax),
        total_cents: total === null ? itemSum : total,
        line_items: items,
    };
}

module.exports = { ITEM_CATEGORIES, normalizeExtraction };
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm test`
Expected: all 5 tests PASS

- [ ] **Step 6: Commit**

```bash
cd /Users/Vishnu/workspace/urbanfix && git add backend/lib/receipts.js backend/test/receipts.test.js backend/package.json && git commit -m "feat: receipt extraction normalizer with cents conversion"
```

---

### Task 2: Bill consolidator (`consolidateReceipts`)

Pure aggregation of many normalized extractions into one itemized bill. No AI here on purpose: totals must be exact arithmetic, not model output.

**Files:**
- Modify: `backend/lib/receipts.js`
- Modify: `backend/test/receipts.test.js`

**Interfaces:**
- Consumes: normalized extractions from Task 1.
- Produces: `consolidateReceipts(receipts)` where `receipts` is `[{document_id, data}]` (`data` = normalized extraction). Returns `{receipt_count, items_subtotal_cents, tax_total_cents, grand_total_cents, categories: [{category, amount_cents, items: [{description, amount_cents, quantity, vendor, document_id}]}]}`, categories and items sorted by amount descending. Task 4's bill endpoint consumes this.

- [ ] **Step 1: Write the failing tests**

Append to `backend/test/receipts.test.js` (and extend the require at the top to `const { normalizeExtraction, consolidateReceipts } = require('../lib/receipts');`):

```js
test('consolidateReceipts groups by category and sorts by amount', () => {
    const receipts = [
        { document_id: 'doc1', data: {
            vendor: 'Lowes', purchase_date: '2026-08-10', currency: 'USD',
            subtotal_cents: 6000, tax_cents: 420, total_cents: 6420,
            line_items: [
                { description: 'Lumber', quantity: 10, unit_price_cents: 500, amount_cents: 5000, category: 'Materials' },
                { description: 'Screws', quantity: null, unit_price_cents: null, amount_cents: 1000, category: 'Materials' },
            ],
        } },
        { document_id: 'doc2', data: {
            vendor: 'City of Spartanburg', purchase_date: null, currency: 'USD',
            subtotal_cents: null, tax_cents: null, total_cents: 15000,
            line_items: [
                { description: 'Building permit', quantity: null, unit_price_cents: null, amount_cents: 15000, category: 'Permits & fees' },
            ],
        } },
    ];
    const out = consolidateReceipts(receipts);
    assert.equal(out.receipt_count, 2);
    assert.equal(out.items_subtotal_cents, 21000);
    assert.equal(out.tax_total_cents, 420);
    assert.equal(out.grand_total_cents, 21420);
    assert.equal(out.categories.length, 2);
    assert.equal(out.categories[0].category, 'Permits & fees');
    assert.equal(out.categories[0].amount_cents, 15000);
    assert.equal(out.categories[1].category, 'Materials');
    assert.equal(out.categories[1].items[0].description, 'Lumber');
    assert.equal(out.categories[1].items[0].vendor, 'Lowes');
    assert.equal(out.categories[1].items[0].document_id, 'doc1');
});

test('consolidateReceipts handles empty input', () => {
    const out = consolidateReceipts([]);
    assert.equal(out.receipt_count, 0);
    assert.equal(out.grand_total_cents, 0);
    assert.deepEqual(out.categories, []);
});
```

- [ ] **Step 2: Run tests to verify the new ones fail**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm test`
Expected: FAIL with `consolidateReceipts is not a function`

- [ ] **Step 3: Write the implementation**

Add to `backend/lib/receipts.js` before `module.exports`, and export it:

```js
// Aggregates normalized extractions into one itemized bill.
// receipts: [{ document_id, data }] where data is a normalizeExtraction result.
function consolidateReceipts(receipts) {
    const byCategory = new Map();
    let grandTotal = 0;
    let taxTotal = 0;

    for (const r of receipts) {
        grandTotal += r.data.total_cents;
        taxTotal += r.data.tax_cents || 0;
        for (const it of r.data.line_items) {
            if (!byCategory.has(it.category)) {
                byCategory.set(it.category, { category: it.category, amount_cents: 0, items: [] });
            }
            const bucket = byCategory.get(it.category);
            bucket.amount_cents += it.amount_cents;
            bucket.items.push({
                description: it.description,
                amount_cents: it.amount_cents,
                quantity: it.quantity,
                vendor: r.data.vendor,
                document_id: r.document_id,
            });
        }
    }

    const categories = [...byCategory.values()].sort((a, b) => b.amount_cents - a.amount_cents);
    for (const c of categories) c.items.sort((a, b) => b.amount_cents - a.amount_cents);

    return {
        receipt_count: receipts.length,
        items_subtotal_cents: categories.reduce((s, c) => s + c.amount_cents, 0),
        tax_total_cents: taxTotal,
        grand_total_cents: grandTotal,
        categories,
    };
}

module.exports = { ITEM_CATEGORIES, normalizeExtraction, consolidateReceipts };
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm test`
Expected: all 7 tests PASS

- [ ] **Step 5: Commit**

```bash
cd /Users/Vishnu/workspace/urbanfix && git add backend/lib/receipts.js backend/test/receipts.test.js && git commit -m "feat: consolidate receipt extractions into itemized bill"
```

---

### Task 3: Combined classify + extract module (`classifyDocument`)

ONE Claude call per file: what kind of document is this, and if it is a receipt, what is on it. Client is injectable so tests never hit the network.

**Files:**
- Create: `backend/lib/classify-document.js`
- Create: `backend/test/classify-document.test.js`
- Modify: `backend/package.json` (dependency, via npm install)
- Modify: `backend/.env` (add `ANTHROPIC_API_KEY`)

**Interfaces:**
- Consumes: `ITEM_CATEGORIES` from `backend/lib/receipts.js`.
- Produces: `classifyDocument({data, mime, filename, client}) -> Promise<{doc_type, receipt}>` where `doc_type` is one of `DOC_TYPES` and `receipt` is the raw dollar-denominated extraction object (or `null` when not a receipt). Also exports `DOC_TYPES` and `VISION_MIMES` (Set). Throws `Error('classification_refused')` on a safety refusal and `Error('empty_model_response')` if no text block comes back. Task 4 consumes all three exports.

- [ ] **Step 1: Install the SDK**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm install @anthropic-ai/sdk`
Expected: `@anthropic-ai/sdk` in `backend/package.json` dependencies

- [ ] **Step 2: Add the API key to the environment**

Append to `backend/.env` (real key from the Anthropic Console; `backend/.env` is gitignored, never commit it):

```
ANTHROPIC_API_KEY=sk-ant-REPLACE_ME
```

Also add `ANTHROPIC_API_KEY` to the Vercel project's environment variables (dashboard, or `vercel env add ANTHROPIC_API_KEY` if the CLI is installed) so production works after deploy.

- [ ] **Step 3: Write the failing tests**

Create `backend/test/classify-document.test.js`:

```js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyDocument, DOC_TYPES, VISION_MIMES } = require('../lib/classify-document');

function fakeClient(response) {
    const calls = [];
    return {
        calls,
        messages: {
            create: async (params) => {
                calls.push(params);
                return response;
            },
        },
    };
}

test('DOC_TYPES and VISION_MIMES are exported', () => {
    assert.deepEqual(DOC_TYPES, ['Photo', 'Plan', 'Receipt', 'Permit', 'Other']);
    assert.ok(VISION_MIMES.has('application/pdf'));
    assert.ok(VISION_MIMES.has('image/jpeg'));
    assert.ok(!VISION_MIMES.has('application/msword'));
});

test('classifyDocument sends an image block plus schema and parses the reply', async () => {
    const raw = {
        doc_type: 'Receipt',
        receipt: { vendor: 'Lowes', purchase_date: null, subtotal: null, tax: null, total: 10, line_items: [] },
    };
    const client = fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(raw) }] });

    const out = await classifyDocument({ data: 'aGVsbG8=', mime: 'image/jpeg', filename: 'IMG_1234.jpg', client });

    assert.deepEqual(out, raw);
    assert.equal(client.calls.length, 1);
    const params = client.calls[0];
    assert.equal(params.model, 'claude-opus-5');
    assert.equal(params.output_config.format.type, 'json_schema');
    const fileBlock = params.messages[0].content[0];
    assert.equal(fileBlock.type, 'image');
    assert.equal(fileBlock.source.media_type, 'image/jpeg');
    assert.equal(fileBlock.source.data, 'aGVsbG8=');
    const textBlock = params.messages[0].content[1];
    assert.ok(textBlock.text.includes('IMG_1234.jpg'));
});

test('classifyDocument sends a document block for PDFs', async () => {
    const client = fakeClient({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"doc_type":"Plan","receipt":null}' }],
    });
    const out = await classifyDocument({ data: 'aGVsbG8=', mime: 'application/pdf', filename: 'floor.pdf', client });
    assert.equal(out.doc_type, 'Plan');
    assert.equal(out.receipt, null);
    const fileBlock = client.calls[0].messages[0].content[0];
    assert.equal(fileBlock.type, 'document');
    assert.equal(fileBlock.source.media_type, 'application/pdf');
});

test('classifyDocument throws on refusal', async () => {
    const client = fakeClient({ stop_reason: 'refusal', content: [] });
    await assert.rejects(
        () => classifyDocument({ data: 'x', mime: 'image/png', filename: 'x.png', client }),
        /classification_refused/
    );
});
```

- [ ] **Step 4: Run tests to verify they fail**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm test`
Expected: FAIL with `Cannot find module '../lib/classify-document'` (receipts tests still pass)

- [ ] **Step 5: Write the implementation**

Create `backend/lib/classify-document.js`:

```js
'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const { ITEM_CATEGORIES } = require('./receipts');

// What a workspace file can be filed under.
const DOC_TYPES = ['Photo', 'Plan', 'Receipt', 'Permit', 'Other'];

// MIME types the vision model can read. Anything else gets a rule-based
// fallback in the process endpoint and never reaches the model.
const VISION_MIMES = new Set([
    'application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp',
]);

const nullable = (type) => ({ anyOf: [{ type }, { type: 'null' }] });

const RECEIPT_FIELDS = {
    type: 'object',
    additionalProperties: false,
    properties: {
        vendor: nullable('string'),
        purchase_date: nullable('string'),
        subtotal: nullable('number'),
        tax: nullable('number'),
        total: nullable('number'),
        line_items: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    description: { type: 'string' },
                    quantity: nullable('number'),
                    unit_price: nullable('number'),
                    amount: { type: 'number' },
                    category: { type: 'string', enum: ITEM_CATEGORIES },
                },
                required: ['description', 'quantity', 'unit_price', 'amount', 'category'],
            },
        },
    },
    required: ['vendor', 'purchase_date', 'subtotal', 'tax', 'total', 'line_items'],
};

const CLASSIFY_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        doc_type: { type: 'string', enum: DOC_TYPES },
        receipt: { anyOf: [RECEIPT_FIELDS, { type: 'null' }] },
    },
    required: ['doc_type', 'receipt'],
};

function buildPrompt(filename) {
    return `This file (name: ${filename}) was uploaded to a home-repair project workspace shared by a contractor and a homeowner.

First classify it as one doc_type:
- Photo: a photo of the job site, damage, progress, or finished work.
- Plan: a drawing, blueprint, floor plan, sketch, or design document.
- Receipt: a purchase receipt or an invoice showing items and amounts paid.
- Permit: a government permit, inspection card, or license.
- Other: anything else (contracts, letters, unreadable files).

If and only if doc_type is Receipt, also fill in the receipt object:
- Amounts are in dollars as plain numbers, no currency symbols.
- purchase_date is the date printed on it, formatted YYYY-MM-DD when readable, otherwise as printed.
- Put every purchased line item in line_items with its printed amount. Do not put subtotal, tax, or total rows in line_items; report those in the top-level fields instead.
- Pick the closest category for each item: ${ITEM_CATEGORIES.join(', ')}.

If doc_type is not Receipt, set receipt to null.`;
}

let defaultClient = null;

// data: base64 string (no newlines). mime: file MIME type. filename: original
// name (context for the model). client: optional injected Anthropic client.
async function classifyDocument({ data, mime, filename, client }) {
    const anthropic = client || (defaultClient ||= new Anthropic());

    const fileBlock = mime === 'application/pdf'
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
        : { type: 'image', source: { type: 'base64', media_type: mime, data } };

    const response = await anthropic.messages.create({
        model: 'claude-opus-5',
        max_tokens: 16000,
        output_config: { format: { type: 'json_schema', schema: CLASSIFY_SCHEMA } },
        messages: [{ role: 'user', content: [fileBlock, { type: 'text', text: buildPrompt(filename) }] }],
    });

    if (response.stop_reason === 'refusal') throw new Error('classification_refused');
    const textBlock = response.content.find(b => b.type === 'text');
    if (!textBlock) throw new Error('empty_model_response');
    return JSON.parse(textBlock.text);
}

module.exports = { classifyDocument, DOC_TYPES, VISION_MIMES, CLASSIFY_SCHEMA };
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm test`
Expected: all 11 tests PASS

- [ ] **Step 7: Commit**

```bash
cd /Users/Vishnu/workspace/urbanfix && git add backend/lib/classify-document.js backend/test/classify-document.test.js backend/package.json backend/package-lock.json && git commit -m "feat: combined document classify plus receipt extract via Claude"
```

---

### Task 4: Backend endpoints (process, bill, edit)

Three routes wired into `backend/server.js`, following the existing document-endpoint patterns (auth, participant resolution, error shapes). No automated endpoint tests: the codebase has no HTTP harness and firebase-admin would need heavy mocking; all pure logic is already unit-tested, endpoints are curl-verified in Task 7.

**Files:**
- Modify: `backend/server.js`
  - requires at the top (after the `require('./lib/email')` line)
  - `DOC_CATEGORIES` constant (around line 1452): add `'Plan'`
  - route block directly after the `DELETE /api/jobs/:jobId/documents/:docId` handler (around line 1880)

**Interfaces:**
- Consumes: `normalizeExtraction`, `consolidateReceipts` (Tasks 1/2); `classifyDocument`, `DOC_TYPES`, `VISION_MIMES` (Task 3); existing `requireAuth`, `getJobForParticipant`, `attachSignedUrls`, `bucket`, `db`, `admin`.
- Produces (Tasks 5/6 consume):
  - `POST /api/jobs/:jobId/documents/:docId/process` -> classifies the doc (and extracts if receipt), updates `job_documents` (`category`, `classified: true`), upserts `receipt_extractions/{docId}` when relevant. Idempotent: already-classified docs return current state unless `?force=1`. Both roles.
  - `GET /api/jobs/:jobId/bill` -> `{summary, receipts: [{document_id, name, download_url, edited, error, status, data}]}` computed live. Both roles.
  - `PATCH /api/jobs/:jobId/documents/:docId/extraction` -> contractor edits (dollars in, revalidated through `normalizeExtraction`), returns updated extraction row.

**Firestore:**
- `job_documents` gains fields: `classified` (bool), `classify_error` (string|null).
- New collection `receipt_extractions` (doc id = job_documents id): `{job_id, document_id, status: 'extracted'|'failed', edited, data, model, error, extractedAt, editedAt?}`.
- Queries used (`job_id` equality, plus one `job_id`+`status` equality pair) need no composite index; Firestore merges single-field indexes for equality-only queries.

- [ ] **Step 1: Add requires and the Plan category**

After the `require('./lib/email')` line:

```js
const { normalizeExtraction, consolidateReceipts } = require('./lib/receipts');
const { classifyDocument, DOC_TYPES, VISION_MIMES } = require('./lib/classify-document');
```

Change the `DOC_CATEGORIES` constant to:

```js
const DOC_CATEGORIES = ['Receipt', 'Invoice', 'Plan', 'Permit', 'Photo', 'Other'];
```

- [ ] **Step 2: Add the route block**

Insert after the `app.delete('/api/jobs/:jobId/documents/:docId', ...)` handler:

```js
// ── SMART DOCUMENTS + LIVE BILL ──────────────────────────────────────────────
// Every upload gets classified by AI (Photo/Plan/Receipt/Permit/Other) via the
// process endpoint, called by the frontend right after /complete. Receipts get
// line items extracted in the same model call, stored in receipt_extractions
// (doc id = document id). The bill is computed live from those extractions.

// Doc categories that count as receipts for the bill (Invoice = legacy data).
const RECEIPT_LIKE = ['Receipt', 'Invoice'];

async function resolveDocsParticipant(req, res) {
    try {
        return await getJobForParticipant(req.params.jobId, req.user.userId);
    } catch (err) {
        if (err.status) res.status(err.status).json({ error: err.message });
        else res.status(500).json({ error: 'Authorization failed.' });
        return null;
    }
}

// Classify one document (and extract it if it is a receipt). Idempotent.
app.post('/api/jobs/:jobId/documents/:docId/process', requireAuth, async (req, res) => {
    if (!bucket) return res.status(503).json({ error: 'Document storage is not configured yet.' });
    const participant = await resolveDocsParticipant(req, res);
    if (!participant) return;

    const docRef = db.collection('job_documents').doc(req.params.docId);
    const docSnap = await docRef.get();
    if (!docSnap.exists || docSnap.data().job_id !== participant.jobId) {
        return res.status(404).json({ error: 'Document not found.' });
    }
    const docData = docSnap.data();
    if (docData.status !== 'ready') {
        return res.status(409).json({ error: 'That file has not finished uploading.' });
    }
    if (docData.classified === true && req.query.force !== '1') {
        const extSnap = await db.collection('receipt_extractions').doc(req.params.docId).get();
        return res.json({
            document: { id: req.params.docId, ...docData },
            extraction: extSnap.exists ? { id: req.params.docId, ...extSnap.data() } : null,
        });
    }

    // Files the model cannot look at: rule-based fallback, no AI call.
    if (!VISION_MIMES.has(docData.mime)) {
        const fallback = (docData.mime || '').startsWith('image/') ? 'Photo' : 'Other';
        await docRef.update({ category: fallback, classified: true, classify_error: null });
        return res.json({
            document: { id: req.params.docId, ...docData, category: fallback, classified: true },
            extraction: null,
        });
    }

    if (!process.env.ANTHROPIC_API_KEY) {
        return res.status(503).json({ error: 'Document sorting is not configured yet.' });
    }

    const extRef = db.collection('receipt_extractions').doc(req.params.docId);
    try {
        const [buf] = await bucket.file(docData.storage_path).download();
        const result = await classifyDocument({
            data: buf.toString('base64'),
            mime: docData.mime,
            filename: docData.original_name || 'file',
        });
        const docType = DOC_TYPES.includes(result.doc_type) ? result.doc_type : 'Other';
        await docRef.update({ category: docType, classified: true, classify_error: null });

        let extraction = null;
        if (docType === 'Receipt') {
            try {
                const data = normalizeExtraction({ is_receipt: true, ...(result.receipt || {}) });
                extraction = {
                    job_id: participant.jobId,
                    document_id: req.params.docId,
                    status: 'extracted',
                    edited: false,
                    data,
                    model: 'claude-opus-5',
                    error: null,
                    extractedAt: admin.firestore.FieldValue.serverTimestamp(),
                };
            } catch (err) {
                // Classified as a receipt but nothing readable on it. Keep the
                // folder assignment; record the failed extraction.
                extraction = {
                    job_id: participant.jobId,
                    document_id: req.params.docId,
                    status: 'failed',
                    edited: false,
                    data: null,
                    model: 'claude-opus-5',
                    error: err.message === 'no_line_items' ? 'no_line_items' : 'extraction_failed',
                    extractedAt: admin.firestore.FieldValue.serverTimestamp(),
                };
            }
            await extRef.set(extraction);
        }

        res.json({
            document: { id: req.params.docId, ...docData, category: docType, classified: true },
            extraction: extraction ? { id: req.params.docId, ...extraction } : null,
        });
    } catch (err) {
        console.error('document process error:', err);
        await docRef.update({ classify_error: 'process_failed' }).catch(() => {});
        res.status(502).json({ error: "Couldn't sort that file right now. It will retry next time the tab loads." });
    }
});

// Live itemized bill for both parties.
app.get('/api/jobs/:jobId/bill', requireAuth, async (req, res) => {
    const participant = await resolveDocsParticipant(req, res);
    if (!participant) return;
    try {
        const extSnap = await db.collection('receipt_extractions')
            .where('job_id', '==', participant.jobId)
            .get();
        const rows = extSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        const extracted = rows.filter(r => r.status === 'extracted');
        const summary = consolidateReceipts(
            extracted.map(r => ({ document_id: r.document_id, data: r.data }))
        );

        // Attach names and fresh download links for every referenced receipt.
        const docIds = rows.map(r => r.document_id);
        const docsById = new Map();
        await Promise.all(docIds.map(async (id) => {
            const snap = await db.collection('job_documents').doc(id).get();
            if (snap.exists) docsById.set(id, snap.data());
        }));
        const receipts = rows.map(r => {
            const d = docsById.get(r.document_id) || {};
            return {
                document_id: r.document_id,
                name: d.original_name || 'Receipt',
                storage_path: d.storage_path || null,
                status: r.status,
                edited: !!r.edited,
                error: r.error || null,
                data: r.data || null,
            };
        });
        await attachSignedUrls(receipts);
        receipts.forEach(r => { delete r.storage_path; });

        res.json({ summary, receipts });
    } catch (err) {
        console.error('bill error:', err);
        res.status(500).json({ error: 'Could not load the bill.' });
    }
});

// Contractor corrects an extraction. Body is dollars; revalidated the same
// way as model output so bad edits cannot corrupt the bill.
app.patch('/api/jobs/:jobId/documents/:docId/extraction', requireAuth, async (req, res) => {
    const participant = await resolveDocsParticipant(req, res);
    if (!participant) return;
    if (participant.role !== 'contractor') {
        return res.status(403).json({ error: 'Only the contractor can edit receipts.' });
    }
    const ref = db.collection('receipt_extractions').doc(req.params.docId);
    const snap = await ref.get();
    if (!snap.exists || snap.data().job_id !== participant.jobId) {
        return res.status(404).json({ error: 'No scanned data for that file yet.' });
    }
    const body = req.body || {};
    let data;
    try {
        data = normalizeExtraction({
            is_receipt: true,
            vendor: typeof body.vendor === 'string' ? body.vendor : null,
            purchase_date: typeof body.purchase_date === 'string' ? body.purchase_date : null,
            subtotal: typeof body.subtotal === 'number' ? body.subtotal : null,
            tax: typeof body.tax === 'number' ? body.tax : null,
            total: typeof body.total === 'number' ? body.total : null,
            line_items: body.line_items,
        });
    } catch (err) {
        return res.status(400).json({ error: 'Each line item needs a description and a dollar amount.' });
    }
    try {
        await ref.update({
            status: 'extracted',
            edited: true,
            data,
            error: null,
            editedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        const updated = await ref.get();
        res.json({ id: req.params.docId, ...updated.data() });
    } catch (err) {
        console.error('extraction edit error:', err);
        res.status(500).json({ error: 'Could not save your changes.' });
    }
});
```

- [ ] **Step 3: Syntax-check and boot the server**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && node --check server.js && npm start` (Ctrl+C after the startup log)
Expected: `node --check` prints nothing; startup logs `Firebase Admin connected` with no crash

- [ ] **Step 4: Run the unit tests to confirm nothing regressed**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm test`
Expected: all 11 tests PASS

- [ ] **Step 5: Commit**

```bash
cd /Users/Vishnu/workspace/urbanfix && git add backend/server.js && git commit -m "feat: document auto-classification, live bill, and extraction edit endpoints"
```

---

### Task 5: Documents tab becomes smart folders

Rework the Documents panel: grouped sections (Receipts, Plans, Photos, Permits, Other) instead of a flat list, auto-process on upload, lazy processing of anything unclassified (covers old docs and chat photo uploads).

**Files:**
- Modify: `project-workspace.html`
  - `loadDocs` / docs render block (around line 1833)
  - `docs-file-input` change listener (around line 1879)
  - `uploadAndSendPhoto` (around line 1730): kick off processing for chat uploads

**Interfaces:**
- Consumes: existing `GET /api/jobs/:jobId/documents`; `POST .../documents/:docId/process` (Task 4); existing `api()`, `uploadViaSignedUrl`, `escHtml`, `showToast`, `project`, `projectId`.
- Produces: `processDocument(docId)` (also used by Task 6's rescan) and a grouped Documents tab. Existing loader name (`loadDocs` or equivalent found in the file) keeps its name so `switchTab` wiring is untouched.

- [ ] **Step 1: Add the process helper**

Near the docs JS:

```js
// Ask the backend to classify (and, for receipts, scan) one document.
async function processDocument(docId, force) {
  const res = await api('/api/jobs/' + encodeURIComponent(projectId)
    + '/documents/' + encodeURIComponent(docId) + '/process' + (force ? '?force=1' : ''),
    { method: 'POST' });
  if (!res || !res.ok) {
    const data = res ? await res.json().catch(() => ({})) : {};
    throw new Error(data.error || 'Could not sort that file.');
  }
  return res.json();
}
```

- [ ] **Step 2: Group the Documents list and add lazy processing**

Replace the flat render inside the existing docs loader with a grouped one, and lazily process at most 3 unclassified docs per load (bounds AI cost on old jobs; repeat visits finish the backlog):

```js
const DOC_GROUPS = [
  { label: 'Receipts', cats: ['Receipt', 'Invoice'] },
  { label: 'Plans',    cats: ['Plan'] },
  { label: 'Photos',   cats: ['Photo'] },
  { label: 'Permits',  cats: ['Permit'] },
  { label: 'Other',    cats: ['Other'] },
];

function renderDocsGrouped(docs) {
  const wrap = document.getElementById('docs-list');
  if (!docs.length) {
    wrap.innerHTML = '<div class="empty"><div class="icon"><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg></div>'
      + 'No files yet. Upload anything and it gets sorted automatically: receipts, plans, photos, permits.</div>';
    return;
  }
  wrap.innerHTML = DOC_GROUPS.map(group => {
    const rows = docs.filter(d => group.cats.includes(d.category));
    if (!rows.length) return '';
    return '<div class="docs-name" style="margin-top:14px;">' + group.label + ' (' + rows.length + ')</div>'
      + rows.map(d => {
          const safeName = escHtml(d.original_name || 'File');
          const sorting = d.classified ? '' : ' <span class="docs-cat">Sorting…</span>';
          const dl = d.download_url
            ? '<a class="docs-download" href="' + escHtml(d.download_url) + '" target="_blank" rel="noopener" aria-label="Download ' + safeName + '">View</a>'
            : '';
          return '<div class="docs-row">'
            + '<div class="docs-icon">' + escHtml((d.category || 'O')[0]) + '</div>'
            + '<div class="docs-meta">'
            +   '<div class="docs-name">' + safeName + '</div>'
            +   '<div class="docs-sub"><span class="docs-cat">' + escHtml(d.category || 'Other') + '</span>'
            +     (d.uploader_name ? ' ' + escHtml(d.uploader_name) : '') + sorting + '</div>'
            + '</div>' + dl
            + '</div>';
        }).join('');
  }).join('');
}

async function processUnclassified(docs) {
  const pending = docs.filter(d => d.status !== 'pending' && d.classified !== true).slice(0, 3);
  if (!pending.length) return false;
  await Promise.all(pending.map(d => processDocument(d.id).catch(err =>
    console.warn('[docs] process failed', d.id, err))));
  return true;
}
```

Inside the existing docs loader, after fetching the docs array: call `renderDocsGrouped(docs)` in place of the old flat rendering, then `if (await processUnclassified(docs)) { /* re-fetch the list once and renderDocsGrouped again */ }`.

- [ ] **Step 3: Auto-process new uploads**

In the `docs-file-input` change listener, after `uploadViaSignedUrl(file, ...)` resolves with `docRow`, replace any manual category handling with:

```js
showToast('Uploaded. Sorting…');
try { await processDocument(docRow.id); } catch (err) { console.warn('[docs] sort failed', err); }
```

then trigger the docs reload as it already does. Remove any UI that asks the user to pick a category; category is now AI-assigned (the mint call may keep sending its provisional default; `process` overwrites it).

In `uploadAndSendPhoto`, after the doc upload succeeds (`docRow` exists), add a non-blocking sort so chat photos also land in the right folder:

```js
processDocument(docRow.id).catch(() => {});
```

- [ ] **Step 4: Verify in the browser**

Dev server up, contractor login, Documents tab. Upload a receipt photo. Expected: "Uploaded. Sorting…" toast, then the file appears under **Receipts** without anyone picking a category. Upload a floor-plan PDF: lands under **Plans**. Send a photo in chat: appears under **Photos** on next Documents load. Old unclassified docs show "Sorting…" once, then settle into folders on reload.

- [ ] **Step 5: Commit**

```bash
cd /Users/Vishnu/workspace/urbanfix && git add project-workspace.html && git commit -m "feat: auto-sorted document folders in workspace"
```

---

### Task 6: Bill tab (live itemized bill + fixes)

New tab. Both parties see the same live bill built from every scanned receipt. Contractor can fix a receipt's items (inline editor) or rescan a file; homeowner is read-only. Every line links back to the original receipt file.

**Files:**
- Modify: `project-workspace.html`
  - Tab bar (next to the `data-tab="documents"` button, around line 950): add Bill tab button
  - New panel section after `panel-documents`
  - `switchTab` else-if chain (around line 1426): wire `bill` to `loadBill()`
  - New JS block near the docs JS

**Interfaces:**
- Consumes: `GET /api/jobs/:jobId/bill`, `PATCH .../documents/:docId/extraction` (Task 4); `processDocument` (Task 5); `api()`, `escHtml`, `showToast`, `project`, `projectId`.
- Produces: `loadBill()`, `fmtMoney(cents)`, inline receipt editor.

- [ ] **Step 1: Add the tab button and panel**

Tab button:

```html
<button class="ws-tab" data-tab="bill" onclick="switchTab('bill')">Bill</button>
```

Panel, after `panel-documents`'s closing tag:

```html
<section class="ws-panel" id="panel-bill">
  <div class="ws-card">
    <div class="docs-toolbar">
      <span class="docs-toolbar-title">Itemized bill</span>
      <span class="docs-sub" id="bill-subtitle"></span>
    </div>
    <div id="bill-summary"><div class="empty">Loading…</div></div>
  </div>
  <div class="ws-card" id="bill-receipts-card" style="margin-top: 16px;">
    <div class="docs-toolbar"><span class="docs-toolbar-title">Receipts behind this bill</span></div>
    <div id="bill-receipts"></div>
  </div>
</section>
```

- [ ] **Step 2: Wire the tab**

In `switchTab`'s else-if chain add:

```js
} else if (targetTab === 'bill') {
  loadBill();
```

- [ ] **Step 3: Add the JS**

```js
// ── Bill tab ──
const billState = { summary: null, receipts: [] };

function fmtMoney(cents) {
  return (typeof cents === 'number') ? '$' + (cents / 100).toFixed(2) : '-';
}

async function loadBill() {
  const wrap = document.getElementById('bill-summary');
  try {
    const res = await api('/api/jobs/' + encodeURIComponent(projectId) + '/bill');
    if (!res || !res.ok) throw new Error('bill fetch failed');
    const payload = await res.json();
    billState.summary = payload.summary;
    billState.receipts = payload.receipts;
    renderBill();
    renderBillReceipts();
  } catch (err) {
    console.warn('[bill] load failed', err);
    wrap.innerHTML = '<div class="empty">Could not load the bill. Reload to try again.</div>';
  }
}

function renderBill() {
  const wrap = document.getElementById('bill-summary');
  const sub = document.getElementById('bill-subtitle');
  const s = billState.summary;
  const urlByDoc = new Map(billState.receipts.map(r => [r.document_id, r.download_url]));

  sub.textContent = 'Updates automatically as receipts are added.';

  if (!s || !s.receipt_count) {
    wrap.innerHTML = '<div class="empty">' + (project.role === 'contractor'
      ? 'No scanned receipts yet. Upload receipts in the Documents tab and the bill builds itself.'
      : 'No receipts on this job yet. As your contractor uploads receipts, the itemized bill shows up here.') + '</div>';
    return;
  }

  const sections = s.categories.map(c =>
    '<div style="margin-top:14px;">'
    + '<div class="docs-name" style="display:flex;justify-content:space-between;">'
    +   '<span>' + escHtml(c.category) + '</span><span>' + fmtMoney(c.amount_cents) + '</span></div>'
    + c.items.map(it => {
        const url = urlByDoc.get(it.document_id);
        const desc = escHtml(it.description)
          + (it.vendor ? ' <span style="opacity:.6;">(' + escHtml(it.vendor) + ')</span>' : '');
        const linked = url
          ? '<a href="' + escHtml(url) + '" target="_blank" rel="noopener" style="color:inherit;">' + desc + '</a>'
          : desc;
        return '<div class="docs-sub" style="display:flex;justify-content:space-between;padding:3px 0;">'
          + '<span>' + linked + '</span><span>' + fmtMoney(it.amount_cents) + '</span></div>';
      }).join('')
    + '</div>'
  ).join('');

  wrap.innerHTML = sections
    + '<div style="margin-top:16px;border-top:1px solid rgba(0,0,0,.08);padding-top:10px;">'
    + '<div class="docs-sub" style="display:flex;justify-content:space-between;"><span>Items</span><span>'
    +   fmtMoney(s.items_subtotal_cents) + '</span></div>'
    + '<div class="docs-sub" style="display:flex;justify-content:space-between;"><span>Tax</span><span>'
    +   fmtMoney(s.tax_total_cents) + '</span></div>'
    + '<div class="docs-name" style="display:flex;justify-content:space-between;margin-top:4px;"><span>Total across '
    +   s.receipt_count + ' receipt' + (s.receipt_count === 1 ? '' : 's') + '</span><span>'
    +   fmtMoney(s.grand_total_cents) + '</span></div>'
    + '</div>';
}

function renderBillReceipts() {
  const wrap = document.getElementById('bill-receipts');
  const isContractor = project.role === 'contractor';
  if (!billState.receipts.length) {
    document.getElementById('bill-receipts-card').style.display = 'none';
    return;
  }
  document.getElementById('bill-receipts-card').style.display = '';
  wrap.innerHTML = billState.receipts.map(r => {
    let statusHtml;
    if (r.status === 'extracted') {
      statusHtml = escHtml(r.data.vendor || 'Unknown vendor')
        + (r.data.purchase_date ? ' · ' + escHtml(r.data.purchase_date) : '')
        + ' · ' + fmtMoney(r.data.total_cents)
        + ' · ' + r.data.line_items.length + ' item' + (r.data.line_items.length === 1 ? '' : 's')
        + (r.edited ? ' <span class="docs-cat">edited</span>' : '');
    } else {
      statusHtml = '<span class="docs-cat">Could not read this one</span>';
    }
    const fixBtn = (isContractor && r.status === 'extracted')
      ? '<button class="docs-download" onclick="toggleBillEdit(\'' + escHtml(r.document_id) + '\')">Fix items</button>'
      : '';
    const rescanBtn = isContractor
      ? '<button class="docs-download" onclick="rescanReceipt(\'' + escHtml(r.document_id) + '\', this)">Rescan</button>'
      : '';
    const dl = r.download_url
      ? '<a class="docs-download" href="' + escHtml(r.download_url) + '" target="_blank" rel="noopener">View</a>'
      : '';
    return '<div class="docs-row">'
      + '<div class="docs-icon">RCT</div>'
      + '<div class="docs-meta">'
      +   '<div class="docs-name">' + escHtml(r.name) + '</div>'
      +   '<div class="docs-sub">' + statusHtml + '</div>'
      + '</div>'
      + fixBtn + rescanBtn + dl
      + '</div>'
      + '<div class="bill-edit" id="bill-edit-' + escHtml(r.document_id) + '" hidden></div>';
  }).join('');
}

async function rescanReceipt(docId, btn) {
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = 'Scanning…';
  try {
    await processDocument(docId, true);
    showToast('Rescanned.');
    await loadBill();
  } catch (err) {
    showToast(err.message || 'Rescan failed.', 'error');
    btn.disabled = false;
    btn.textContent = prev;
  }
}

// ── Inline line item editor (contractor only) ──
const BILL_CATS = ['Materials', 'Labor', 'Equipment rental', 'Permits & fees', 'Disposal', 'Other'];

function billEditRowHtml(it) {
  return '<div class="bill-edit-row" style="display:flex;gap:6px;margin-top:6px;">'
    + '<input type="text" data-field="description" value="' + escHtml(it ? it.description : '') + '" placeholder="Item" style="flex:2;min-width:0;">'
    + '<select data-field="category" style="flex:1;">'
    +   BILL_CATS.map(c => '<option' + (it && c === it.category ? ' selected' : '') + '>' + escHtml(c) + '</option>').join('')
    + '</select>'
    + '<input type="number" step="0.01" min="0" data-field="amount" value="'
    +   (it ? (it.amount_cents / 100).toFixed(2) : '') + '" placeholder="0.00" style="width:90px;">'
    + '<button class="docs-download" onclick="this.parentElement.remove()">Remove</button>'
    + '</div>';
}

function toggleBillEdit(docId) {
  const box = document.getElementById('bill-edit-' + docId);
  if (!box.hidden) { box.hidden = true; box.innerHTML = ''; return; }
  const r = billState.receipts.find(x => x.document_id === docId);
  if (!r || r.status !== 'extracted') return;
  box.innerHTML = r.data.line_items.map(it => billEditRowHtml(it)).join('')
    + '<div style="margin-top:8px;display:flex;gap:8px;">'
    + '<button class="docs-download" onclick="addBillEditRow(\'' + escHtml(docId) + '\')">Add item</button>'
    + '<button class="docs-upload-btn" style="padding:7px 12px;font-size:0.8rem;" onclick="saveBillEdit(\'' + escHtml(docId) + '\', this)">Save</button>'
    + '</div>';
  box.hidden = false;
}

function addBillEditRow(docId) {
  const box = document.getElementById('bill-edit-' + docId);
  const row = document.createElement('div');
  row.innerHTML = billEditRowHtml(null);
  box.insertBefore(row.firstElementChild, box.lastElementChild);
}

async function saveBillEdit(docId, btn) {
  const box = document.getElementById('bill-edit-' + docId);
  const r = billState.receipts.find(x => x.document_id === docId);
  const line_items = [...box.querySelectorAll('.bill-edit-row')].map(row => ({
    description: row.querySelector('[data-field="description"]').value,
    quantity: null,
    unit_price: null,
    amount: parseFloat(row.querySelector('[data-field="amount"]').value),
    category: row.querySelector('[data-field="category"]').value,
  }));
  btn.disabled = true;
  try {
    const res = await api('/api/jobs/' + encodeURIComponent(projectId)
      + '/documents/' + encodeURIComponent(docId) + '/extraction', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vendor: r.data.vendor,
        purchase_date: r.data.purchase_date,
        tax: r.data.tax_cents === null ? null : r.data.tax_cents / 100,
        total: null,
        line_items,
      }),
    });
    if (!res) throw new Error('No response from server.');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not save.');
    showToast('Receipt updated. Bill recalculated.');
    await loadBill();
  } catch (err) {
    showToast(err.message || 'Could not save.', 'error');
    btn.disabled = false;
  }
}
```

Note: `total: null` on save means the backend recomputes the receipt total from the edited items (`normalizeExtraction`'s fallback), keeping the bill consistent with the edits.

- [ ] **Step 4: Verify in the browser**

Contractor: Bill tab shows categories, item lines linking to the original receipt files, tax and grand total. Fix items on a receipt, Save: bill recalculates immediately. Rescan re-runs AI on the file. Homeowner: same bill, same numbers, links work, no Fix/Rescan buttons.

- [ ] **Step 5: Commit**

```bash
cd /Users/Vishnu/workspace/urbanfix && git add project-workspace.html && git commit -m "feat: live itemized bill tab with inline receipt fixes"
```

---

### Task 7: End-to-end verification

No new code. Prove the whole flow against the real dev server, both roles, plus error paths.

**Files:** none.

- [ ] **Step 1: Unit tests green**

Run: `cd /Users/Vishnu/workspace/urbanfix/backend && npm test`
Expected: all 11 tests PASS

- [ ] **Step 2: API smoke via curl**

Dev server running; contractor JWT from localStorage; export `TOKEN`, `JOB`, and a receipt `DOC` id:

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" "http://localhost:3000/api/jobs/$JOB/documents/$DOC/process" | head -c 400
```

Expected: JSON with `document.category` set (e.g. `"Receipt"`) and, for receipts, an `extraction` with `status: "extracted"` and cents fields.

```bash
curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:3000/api/jobs/$JOB/bill" | head -c 400
```

Expected: `{"summary":{"receipt_count":...,"categories":[...]},"receipts":[...]}`.

- [ ] **Step 3: Negative paths**

- Homeowner token on `PATCH .../documents/$DOC/extraction` returns 403.
- `process` on a doc from a different job returns 404.
- Repeat `process` without `force=1` returns instantly with the stored result (no second AI call: watch server logs).
- With `ANTHROPIC_API_KEY` unset, `process` on an image returns 503 "Document sorting is not configured yet."

- [ ] **Step 4: Full browser walkthrough**

Contractor: upload receipt photo + plan PDF + jobsite photo in Documents tab, watch them land in the right folders with zero clicks; open Bill tab, see itemized bill; fix one wrong amount; rescan one receipt. Homeowner (second browser/profile): Documents folders visible, Bill tab shows identical numbers, item links open original receipts, no edit controls anywhere.

- [ ] **Step 5: Confirm clean tree**

```bash
cd /Users/Vishnu/workspace/urbanfix && git status
```

Expected: clean (or commit stragglers with a `fix:` message).

---

## Self-Review Notes

- **Spec coverage:** auto-segregated Documents folders (Tasks 3, 4 process endpoint, 5 UI); Bill tab with itemized bill from all receipts (Tasks 2, 4 bill endpoint, 6 UI); both product decisions honored: bill is live to both parties (no publish step anywhere) and classification+extraction is automatic on every upload (frontend awaits `process` right after `/complete`; lazy sweep catches strays).
- **Type consistency:** `normalizeExtraction` output field names (`total_cents`, `line_items[].amount_cents`) match `consolidateReceipts`, the endpoints, and both tabs. `DOC_TYPES` strings match `DOC_CATEGORIES` additions and the frontend `DOC_GROUPS`. `ITEM_CATEGORIES` matches the schema enum, PATCH fallback, and `BILL_CATS`. `processDocument` is defined in Task 5 and consumed by Task 6's rescan.
- **Serverless safety:** no post-response background AI work; `process` is a frontend-awaited request. Idempotency guard prevents duplicate AI spend; lazy sweep is capped at 3 per load.
- **Known scope cuts (deliberate, YAGNI):** no PDF export of the bill, no contractor markup/margin on top of receipt costs, no multi-currency, no reclassify-by-drag UI (rescan + backend `force` flag cover mistakes), no automated Express endpoint tests (no harness in this codebase; pure logic unit-tested, endpoints curl-verified).

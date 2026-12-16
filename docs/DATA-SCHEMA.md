# UrbanFix Data Schema & Data Flow

Reverse-engineered from `backend/server.js` (2,527 lines), `backend/lib/*`, and `backend/seed.js`.
Everything below reflects what the code actually writes, not what was intended.

---

## 1. The big picture

There is **no Firestore client SDK in the frontend**. Zero HTML files import Firebase. Every read and
write goes through the Express API in `backend/server.js`, which uses the **Firebase Admin SDK** with a
service account. Practical consequence:

- Firestore security rules are **irrelevant to your app today**. All access control lives in your
  Express route handlers (`requireAuth`, `getJobForParticipant`, `resolveLeadParties`).
- The Admin SDK bypasses rules entirely. If a route forgets an ownership check, the data is exposed.
  There is no second line of defense.

```
Browser (static HTML on Vercel)
        │  fetch() + JWT Bearer token
        ▼
Express API (backend/server.js)
        │  Firebase Admin SDK (service account, full trust)
        ├──► Firestore   (15 collections, all top-level, no subcollections)
        ├──► Cloud Storage (job-documents/{jobId}/...)
        ├──► Anthropic API (receipt/document classification)
        └──► Resend (transactional email: magic links, password resets)
```

**Auth model:** stateless JWT signed with `JWT_SECRET`. Payload is `{ userId, role }`.
Contractors/homeowners get 7 days. Magic-link exchange gets 30 days.
There is no session store, no revocation, no refresh token.

---

## 2. Collections

15 top-level collections. **No subcollections anywhere** — every relationship is a string foreign key
stored on the child document, joined manually in application code.

| Collection | Purpose | Doc ID | Key foreign keys |
|---|---|---|---|
| `users` | Auth identity for both roles | auto | — |
| `leads` | Homeowner service request | auto | `userId`, `assigned_contractor_id` |
| `contractors` | Contractor profile | auto | `userId` |
| `homeowners` | Magic-link token holder | **= `users` doc id** | (id is the FK) |
| `clients` | Contractor's CRM contact | auto | `contractor_user_id` |
| `jobs` | The project record (aka "project") | auto | `contractor_user_id`, `client_id`, `lead_id`, `homeowner_user_id` |
| `messages` | Chat, scoped to a lead | auto | `lead_id`, `sender_id`, `receiver_id`, `attachment_doc_id` |
| `appointments` | Proposed/confirmed visits | auto | `lead_id`, `job_id`, both user ids |
| `milestones` | Project timeline entries | auto | `project_id` (→ `jobs` id) |
| `job_documents` | File metadata (bytes in Storage) | auto | `job_id`, `lead_id`, `uploader_id` |
| `receipt_extractions` | AI-parsed receipt line items | **= `job_documents` doc id** | `job_id`, `document_id` |
| `employees` | Contractor's crew roster | auto | `contractor_id` |
| `employee_assignments` | Crew scheduled to a day | auto | `employee_id`, `project_id`, `milestone_id` |
| `invoices` | Read-only today | auto | `contractor_user_id` |
| `password_resets` | Short-lived reset tokens | auto | `userId` |

---

## 3. Entity relationships

```mermaid
erDiagram
    users ||--o| contractors : "profile (role=contractor)"
    users ||--o| homeowners : "same doc id (magic link)"
    users ||--o{ leads : "userId"
    leads ||--o| jobs : "lead_id (1:1 on accept)"
    leads ||--o{ messages : "lead_id"
    leads ||--o{ appointments : "lead_id"
    clients ||--o{ jobs : "client_id"
    users ||--o{ clients : "contractor_user_id"
    jobs ||--o{ milestones : "project_id"
    jobs ||--o{ job_documents : "job_id"
    job_documents ||--o| receipt_extractions : "shared doc id"
    users ||--o{ employees : "contractor_id"
    employees ||--o{ employee_assignments : "employee_id"
    jobs ||--o{ employee_assignments : "project_id"
    milestones ||--o{ employee_assignments : "milestone_id"
```

**The critical join to understand:** a `lead` and a `job` are the same real-world thing at two stages
of life. Chat and appointments hang off `lead_id`. Documents, milestones, and crew hang off `job_id`.
The code constantly translates between the two (`resolveLeadParties` vs `getJobForParticipant`).
That split is the single biggest source of complexity in the backend.

---

## 4. Document shapes

### `users`
```js
{
  name, email,              // email lowercased + trimmed, uniqueness enforced by query not index
  password_hash,            // bcrypt, cost 10
  role: 'homeowner' | 'contractor',
  status: 'active',
  createdAt: Timestamp,
  // contractors only:
  subscription: {
    plan: 'Starter' | 'Pro' | 'Elite',
    status: 'trial',
    trial_ends_at: ISO string,   // note: string, not Timestamp
    billing_date: null
  }
}
```

### `leads`
```js
{
  userId,                   // → users
  name, email, phone,
  service,                  // required; the trade
  job_title, description, urgency, property_type,
  home_size, budget_range, zip_code, photo_url, availability,
  status: 'New' | 'Open' | 'Matched' | 'declined',
  assigned_contractor_id,   // → users (contractor), null until accepted
  contractor_name,          // denormalized on accept
  declined_by,              // set on decline
  responded_at, createdAt
}
```

### `jobs` (the project)
```js
{
  contractor_user_id,       // → users
  client_id,                // → clients
  lead_id,                  // → leads
  homeowner_user_id,        // → users
  title, description, trade,
  stage: 'New' | 'Scheduled' | 'In Progress' | 'Completed' | 'Invoiced',
  priority: 'Urgent' | 'Normal',   // 'Urgent' iff lead.urgency === 'ASAP'
  position: 0,              // kanban ordering
  createdAt, updatedAt
}
```

### `messages`
```js
{
  lead_id, sender_id, receiver_id,
  body,                     // phone numbers blocked server-side (422 PHONE_BLOCKED)
  attachment_doc_id,        // optional, → job_documents; validated same-lead
  is_system: true,          // system messages only; sender_id='system', receiver_id=null
  createdAt
}
```

### `job_documents`
```js
{
  job_id, lead_id,
  uploader_id, uploader_role, uploader_name,
  original_name, mime, size,
  storage_path,             // job-documents/{jobId}/{ts}-{rand}-{safeName}
  category: 'Receipt'|'Invoice'|'Plan'|'Permit'|'Photo'|'Other',
  status: 'pending' | 'ready',
  classified: bool, classify_error,
  createdAt, uploadedAt
}
```

### `receipt_extractions` (doc id == the `job_documents` id)
```js
{
  job_id, document_id,
  status: 'extracted' | 'failed',
  edited: bool,
  model: 'claude-opus-5',
  error: null | 'no_line_items' | 'extraction_failed',
  data: {                   // all money in integer CENTS
    vendor, purchase_date, currency: 'USD',
    subtotal_cents, tax_cents, total_cents,
    line_items: [{ description, quantity, unit_price_cents, amount_cents,
                   category: 'Materials'|'Labor'|'Equipment rental'|'Permits & fees'|'Disposal'|'Other' }]
  },
  extractedAt
}
```

### `appointments`
```js
{
  lead_id, job_id,
  contractor_user_id, homeowner_user_id,
  proposed_by, proposer_role,
  scheduled_at, duration_minutes,        // mirrors proposed_slots[0] for legacy readers
  proposed_slots: [{ scheduled_at: Timestamp, duration_minutes }],
  confirmed_slot_index: null | number,
  type: 'site_visit' | 'work',
  status: 'proposed' | ...,
  notes, createdAt, updatedAt
}
```

### `milestones`, `employees`, `employee_assignments`
```js
// milestones
{ project_id, title, scheduled_date, homeowner_note,
  status: 'upcoming'|'in_progress'|'completed', sort_order, createdAt, updatedAt }

// employees
{ contractor_id, name, role, phone, email, is_active, createdAt }

// employee_assignments
{ employee_id, project_id, milestone_id, assigned_date /* 'YYYY-MM-DD' string */,
  shift_start, shift_end, notes, createdAt }
```

### `homeowners` (doc id == `users` id)
```js
{ name, email, phone, address, access_token /* crypto.randomUUID() */, createdAt, updatedAt }
```

---

## 5. The core data flow: lead → project

```mermaid
sequenceDiagram
    participant H as Homeowner
    participant API as Express API
    participant FS as Firestore
    participant C as Contractor

    H->>API: POST /api/auth/register/homeowner
    API->>FS: users.add({role:'homeowner'})
    API->>FS: leads.add({status:'New', userId})
    API-->>H: JWT (7d)

    C->>API: GET /api/leads
    API->>FS: leads.where(status in ['New','Open'])
    Note over API: no geo/trade filter — every contractor sees every open lead

    C->>API: POST /api/leads/:id/accept
    API->>FS: runTransaction: lead.status → 'Matched'
    API->>FS: clients.add() or reuse by (contractor_user_id, email)
    API->>FS: jobs.add({lead_id, client_id, homeowner_user_id, stage:'New'})
    API->>FS: homeowners.set({access_token}) if absent
    API-->>H: magic-link email (Resend)
    API-->>C: {jobId, clientId}

    H->>API: POST /api/auth/magic-link {token}
    API->>FS: homeowners.where(access_token == token)
    API-->>H: JWT (30d)

    Note over H,C: shared project space now live
    H->>API: POST /api/messages {lead_id}
    C->>API: POST /api/jobs/:jobId/documents/upload-url
    C->>API: POST /api/projects/:id/milestones
```

### Document upload is a two-step handshake
1. `POST /api/jobs/:jobId/documents/upload-url` → writes a `job_documents` row with `status:'pending'`
   and mints a **15-minute v4 signed PUT URL** to Cloud Storage.
2. Browser PUTs bytes directly to GCS (never through your server).
3. `POST .../complete` → server verifies the object exists, flips `status:'ready'`, records real size,
   returns a 1-hour signed read URL.

Pending rows are filtered out of list views and rejected as message attachments. That handshake is
well built — keep it.

### Receipt → live bill
`POST /api/jobs/:jobId/documents/:docId/process` sends the file to Claude, classifies it into one of
5 doc types, and if `Receipt`, extracts line items into `receipt_extractions` (same doc id).
`GET /api/jobs/:jobId/bill` aggregates all extractions for the job into a categorized itemized bill.
Both parties can read it. Money is stored in cents throughout — good call.

---

## 6. Things you should know are wrong or fragile

These are real, not nitpicks. Ranked by what will bite you first.

**1. `contractors` and `homeowners` are half-dead tables.**
`contractors` is written once at registration and then never read for anything meaningful —
`getContractorName()` reads from `users`, not `contractors`. `homeowners` exists only to hold a magic-link
token. You have profile data in three places with no sync. Pick one: either `users` holds everything with
a role discriminator, or role tables are authoritative. Right now it's neither.

**2. Email uniqueness is not enforced.**
Registration does a `where('email','==',...)` read then an `add()`. Two simultaneous signups with the
same email both pass the check and both write. Fix: use the email as the `users` document ID, or write
through a transaction against a `usernames/{email}` reservation doc.

**3. Every contractor sees every open lead, statewide.**
`GET /api/leads` filters on status only. No zip, no trade, no radius. That's fine with one anchor
contractor. It breaks the moment you have two contractors in Greenville and one in Spartanburg — and it
breaks your lead-pricing story, because a lead's value depends on it being routed, not broadcast.

**4. `password_resets` never expires server-side and is never cleaned up.**
`expiresAt` is checked as `reset.expiresAt < Date.now()` — a raw number comparison, so it's stored as a
JS timestamp, not a Firestore Timestamp. Rows are only deleted on successful use. Unused tokens
accumulate forever. Add a TTL policy on the collection.

**5. Timestamp types are inconsistent.**
`serverTimestamp()` in most places, ISO strings in `subscription.trial_ends_at`, `'YYYY-MM-DD'` strings
in `employee_assignments.assigned_date`, raw ms numbers in `password_resets.expiresAt`, real
`Timestamp` in `appointments.proposed_slots`. Any future reporting query will hurt.

**6. In-memory sorting instead of indexed queries.**
`GET /api/leads` pulls all matching docs and sorts in JS. Same pattern in several places. Fine at
hundreds of docs, a cost and latency problem at tens of thousands. `invoices` is the only collection
using `orderBy` — and it's read-only, nothing writes to it.

**7. `invoices` is a phantom collection.**
One read route, zero writes. Either it's dead code or your billing flow was never finished. Given the
lead-pricing model, this is the collection that has to exist before you can charge anyone.

**8. `job_documents.lead_id` is denormalized and can drift.**
It's copied from `job.lead_id` at upload time. If a job's lead binding ever changes, attachments
silently orphan. Low likelihood today, but it's the kind of thing that causes a "why can't I see my
photos" support ticket you can't reproduce.

**9. No Firestore security rules committed to the repo.**
Not currently exploitable (no client SDK), but the day your PM's React migration adds direct Firestore
reads for real-time chat — which is the obvious next move — an unlocked database becomes a breach.
Write the rules *before* that migration, not after.

**10. `firebase-service-account.json` sits in `backend/` — but it's clean.**
Checked: `git log --all` shows zero commits touching it, and it's gitignored in two places. Same for
`.env`. Nothing to rotate. Keep it that way — that key is full admin on your entire database.

---

## 7. What I'd do about it, in order

1. **This week:** enforce email uniqueness via doc-ID-keyed users. It's a real double-account bug waiting on a race.
2. **Before the second contractor onboards:** add zip/trade filtering to `GET /api/leads`. This is a business blocker, not a tech one.
3. **Before the React migration ships:** write and deploy Firestore security rules, and decide whether the frontend is allowed to touch Firestore directly at all. Say no if you can — the Admin-SDK-behind-an-API pattern you have is easier to reason about.
4. **Before you charge anyone:** build the `invoices` write path. Right now there is no record of a contractor accepting a priced lead.
5. **Cleanup, low urgency:** collapse `contractors`/`homeowners` into `users`, normalize timestamp types.

require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const bcrypt  = require('bcryptjs');
const admin   = require('firebase-admin');
const path    = require('path');
const fs      = require('fs');
const crypto  = require('crypto');
const { Readable } = require('stream');
const Busboy = require('busboy');
const rateLimit = require('express-rate-limit');

const jwt = require('jsonwebtoken');
const { sendMagicLink, buildMagicLinkUrl, sendPasswordReset, buildPasswordResetUrl } = require('./lib/email');
const { normalizeExtraction, consolidateReceipts } = require('./lib/receipts');
const { classifyDocument, DOC_TYPES, VISION_MIMES } = require('./lib/classify-document');

// ── Firebase Init ─────────────────────────────────────────────────────────────
const parseFirebaseServiceAccount = (raw) => {
    try {
        return JSON.parse(raw);
    } catch (err) {
        const normalized = raw.replace(
            /("private_key"\s*:\s*")([\s\S]*?)(")/,
            (_match, prefix, key, suffix) => prefix + key.replace(/\r?\n/g, '\\n') + suffix
        );

        return JSON.parse(normalized);
    }
};

const loadFirebaseServiceAccount = () => {
    const localServiceAccountPath = path.join(__dirname, 'firebase-service-account.json');
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;

    if (raw) {
        try {
            return parseFirebaseServiceAccount(raw);
        } catch (err) {
            if (!fs.existsSync(localServiceAccountPath)) {
                throw err;
            }

            console.warn('WARN: FIREBASE_SERVICE_ACCOUNT is invalid; using backend/firebase-service-account.json instead.');
        }
    }

    if (fs.existsSync(localServiceAccountPath)) {
        return require(localServiceAccountPath);
    }

    throw new Error('Set FIREBASE_SERVICE_ACCOUNT or add backend/firebase-service-account.json');
};

let serviceAccount;
try {
    serviceAccount = loadFirebaseServiceAccount();
    if (typeof serviceAccount.private_key === 'string') {
        serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }
} catch (err) {
    console.error('FATAL: Failed to parse FIREBASE_SERVICE_ACCOUNT:', err.message);
    process.exit(1);
}
 
// Firebase Storage bucket autodetect.
// - Honors FIREBASE_STORAGE_BUCKET if set.
// - Otherwise tries "<project-id>.firebasestorage.app" (the naming used for projects
//   created since Oct 2024) first, then falls back to "<project-id>.appspot.com" for
//   older projects. The first one that responds to a metadata probe wins.
const candidateBuckets = (() => {
    if (process.env.FIREBASE_STORAGE_BUCKET) return [process.env.FIREBASE_STORAGE_BUCKET];
    if (!serviceAccount.project_id) return [];
    return [
        `${serviceAccount.project_id}.firebasestorage.app`,
        `${serviceAccount.project_id}.appspot.com`,
    ];
})();

admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    storageBucket: candidateBuckets[0] || undefined,
});

const db = admin.firestore();

// Resolved at boot. Initialized to the first candidate so handlers can run before
// the probe finishes; the probe swaps it out if a later candidate is the real one.
let bucket = candidateBuckets.length ? admin.storage().bucket(candidateBuckets[0]) : null;
let bucketStatus = { ok: false, name: bucket ? bucket.name : null, reason: bucket ? 'probing' : 'not_configured' };

async function probeBuckets() {
    for (const name of candidateBuckets) {
        const candidate = admin.storage().bucket(name);
        try {
            const [exists] = await candidate.exists();
            if (exists) {
                bucket = candidate;
                bucketStatus = { ok: true, name, reason: 'ok' };
                console.log('✅ Storage bucket:', name);
                return;
            }
        } catch (err) {
            console.warn(`⚠ Storage probe failed for ${name}:`, err.code || err.message);
        }
    }
    bucket = null;
    bucketStatus = {
        ok: false,
        name: null,
        reason: candidateBuckets.length ? 'no_bucket_found' : 'not_configured',
        tried: candidateBuckets,
    };
    console.warn('⚠ No reachable Firebase Storage bucket found. Uploads will return 503.');
}
probeBuckets();

const app  = express();
const port = process.env.PORT || 3000;

if (!process.env.JWT_SECRET) {
    console.error('FATAL: JWT_SECRET environment variable is not set.');
    process.exit(1);
}
const JWT_SECRET = process.env.JWT_SECRET;

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please try again in 15 minutes.' }
});

app.use(cors());
app.use(express.json());
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({ error: 'Malformed JSON' });
    }
    next();
});

// Serve static frontend files
const frontendRoot = path.join(__dirname, '../');
app.use(express.static(frontendRoot));

// ── LEGACY API PREFIX ─────────────────────────────────────────────────────────
// Decision A1: /api/legacy/* is a permanent compatibility boundary, not
// temporary scaffolding. It lets the new app own /api/* while Express keeps
// answering the same handlers under the prefix, so both can serve traffic
// during the migration. Rewriting here, ahead of every route, means no handler
// below has to know the prefix exists.
//
// The log line is the point of keeping it: per-path usage tells us which
// legacy paths are still called, which is the only honest way to know when one
// can be retired.
const LEGACY_PREFIX = '/api/legacy/';
app.use((req, _res, next) => {
    if (req.url.startsWith(LEGACY_PREFIX)) {
        const rewritten = '/api/' + req.url.slice(LEGACY_PREFIX.length);
        console.log(JSON.stringify({
            level: 'info',
            message: 'legacy api path',
            from: req.path,
            to: rewritten.split('?')[0],
            method: req.method,
            time: new Date().toISOString(),
        }));
        req.url = rewritten;
    }
    next();
});

console.log('✅ Firebase Admin connected to project:', serviceAccount.project_id);

// ── AUTH MIDDLEWARE ───────────────────────────────────────────────────────────
const requireAuth = (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized: Missing or invalid token' });
    }
    const token = authHeader.split(' ')[1];
    try {
        req.user = jwt.verify(token, JWT_SECRET);
        next();
    } catch (e) {
        return res.status(401).json({ error: 'Unauthorized: Invalid token' });
    }
};

// ── HEALTH ────────────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => res.json({ status: 'OK', db: 'Firestore' }));

// ── REGISTER: HOMEOWNER ───────────────────────────────────────────────────────
app.post('/api/auth/register/homeowner', authLimiter, async (req, res) => {
    const {
        name, email, password, phone,
        service, job_title, description,
        urgency, property_type, home_size, budget_range, zip_code, photo_url, availability
    } = req.body;

    if (!name || !email || !password || !service) {
        return res.status(400).json({ error: 'Name, email, password, and service are required.' });
    }

    const normalizedEmail = email.toLowerCase().trim();

    try {
        // Check duplicate email
        const existing = await db.collection('users').where('email', '==', normalizedEmail).get();
        if (!existing.empty) {
            return res.status(409).json({ error: 'An account with this email already exists.' });
        }

        const password_hash = await bcrypt.hash(password, 10);
        const userRef = await db.collection('users').add({
            name, email: normalizedEmail, password_hash,
            role: 'homeowner',
            status: 'active',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const leadRef = await db.collection('leads').add({
            userId: userRef.id,
            name, email: normalizedEmail,
            phone: phone || null,
            service,
            job_title: job_title || null,
            description: description || null,
            urgency: urgency || null,
            property_type: property_type || null,
            home_size: home_size || null,
            budget_range: budget_range || null,
            zip_code: zip_code || null,
            photo_url: photo_url || null,
            availability: availability || null,
            status: 'New',
            assigned_contractor_id: null,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const token = jwt.sign({ userId: userRef.id, role: 'homeowner' }, JWT_SECRET, { expiresIn: '7d' });

        res.status(201).json({
            message: 'Account created and request submitted!',
            userId:  userRef.id,
            leadId:  leadRef.id,
            role:    'homeowner',
            name,
            token
        });
    } catch (err) {
        console.error('Register homeowner error:', err);
        res.status(500).json({ error: 'Failed to create account.' });
    }
});

// ── REGISTER: CONTRACTOR ──────────────────────────────────────────────────────
app.post('/api/auth/register/contractor', authLimiter, async (req, res) => {
    const { name, email, password, phone, trade, experience_years, plan } = req.body;

    if (!name || !email || !password || !phone || !trade) {
        return res.status(400).json({ error: 'Name, email, password, phone, and trade are required.' });
    }
    if (password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }

    const normalizedEmail = email.toLowerCase().trim();

    const validPlans   = ['Starter', 'Pro', 'Elite'];
    const selectedPlan = validPlans.includes(plan) ? plan : 'Starter';

    try {
        const existing = await db.collection('users').where('email', '==', normalizedEmail).get();
        if (!existing.empty) {
            return res.status(409).json({ error: 'An account with this email already exists.' });
        }

        const password_hash = await bcrypt.hash(password, 10);

        const trialEnd = new Date();
        trialEnd.setDate(trialEnd.getDate() + 14);

        const userRef = await db.collection('users').add({
            name, email: normalizedEmail, password_hash,
            role:   'contractor',
            status: 'active',
            subscription: {
                plan:          selectedPlan,
                status:        'trial',
                trial_ends_at: trialEnd.toISOString(),
                billing_date:  null
            },
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const contractorRef = await db.collection('contractors').add({
            userId: userRef.id,
            name, email: normalizedEmail, phone, trade,
            experience_years: experience_years || null,
            status:    'active',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const token = jwt.sign({ userId: userRef.id, role: 'contractor' }, JWT_SECRET, { expiresIn: '7d' });

        res.status(201).json({
            message:      'Account created! Your 14-day free trial has started.',
            userId:       userRef.id,
            contractorId: contractorRef.id,
            plan:         selectedPlan,
            role:         'contractor',
            name,
            token
        });
    } catch (err) {
        console.error('Register contractor error:', err);
        res.status(500).json({ error: 'Failed to create account.' });
    }
});

// ── LOGIN ─────────────────────────────────────────────────────────────────────
app.post('/api/auth/login', authLimiter, async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
    }

    const normalizedEmail = email.toLowerCase().trim();

    try {
        const snap = await db.collection('users').where('email', '==', normalizedEmail).get();
        if (snap.empty) {
            return res.status(401).json({ error: 'Invalid email or password.' });
        }

        const userDoc = snap.docs[0];
        const user    = userDoc.data();

        const match = await bcrypt.compare(password, user.password_hash);
        if (!match) {
            return res.status(401).json({ error: 'Invalid email or password.' });
        }

        const token = jwt.sign({ userId: userDoc.id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });

        res.json({
            message:      'Login successful',
            userId:       userDoc.id,
            role:         user.role,
            name:         user.name,
            status:       user.status,
            subscription: user.subscription || null,
            token
        });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ error: 'Login failed.' });
    }
});

// ── FORGOT PASSWORD ───────────────────────────────────────────────────────────
app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
    const { email } = req.body || {};
    if (!email) {
        return res.status(400).json({ error: 'Email is required.' });
    }
    const normalizedEmail = email.toLowerCase().trim();
    // Diagnostic: indicate Resend config visibility at runtime. Logs only that the key is present, never its value.
    console.log('[forgot-password] start', {
        email: normalizedEmail,
        hasResendKey: !!process.env.RESEND_API_KEY,
        emailFrom: process.env.EMAIL_FROM || '(unset, default)',
        frontendUrl: process.env.FRONTEND_URL || '(unset, default)'
    });
    try {
        const snap = await db.collection('users').where('email', '==', normalizedEmail).get();
        if (snap.empty) {
            console.log('[forgot-password] no user matched, returning generic 200');
        } else {
            const userDoc = snap.docs[0];
            const user = userDoc.data();
            const token = crypto.randomBytes(32).toString('hex');
            const expiresAt = Date.now() + 3600000;
            await db.collection('password_resets').add({
                email: normalizedEmail,
                token,
                userId: userDoc.id,
                expiresAt
            });
            const resetUrl = buildPasswordResetUrl(token);
            console.log('[forgot-password] user matched, attempting send', { userId: userDoc.id, resetUrlHost: resetUrl.split('?')[0] });
            const result = await sendPasswordReset({ to: normalizedEmail, name: user.name, resetUrl, token });
            if (!result.ok) {
                console.error('[forgot-password] send failed:', result);
            } else if (result.stubbed) {
                console.warn('[forgot-password] send went through STUB path (RESEND_API_KEY not set in this deploy)');
            } else {
                console.log('[forgot-password] send ok, resend id:', result.id);
            }
        }
        res.json({ message: 'If that email exists, a reset link has been sent.' });
    } catch (err) {
        console.error('Forgot password error:', err);
        res.status(500).json({ error: 'Failed to process request.' });
    }
});

// ── RESET PASSWORD ────────────────────────────────────────────────────────────
app.post('/api/auth/reset-password', authLimiter, async (req, res) => {
    const { token, password } = req.body || {};
    if (!token || !password || password.length < 8) {
        return res.status(400).json({ error: 'Token and a password of at least 8 characters are required.' });
    }
    try {
        const snap = await db.collection('password_resets').where('token', '==', token).limit(1).get();
        if (snap.empty) {
            return res.status(400).json({ error: 'Reset link is invalid or has expired.' });
        }
        const resetDoc = snap.docs[0];
        const reset = resetDoc.data();
        if (!reset.expiresAt || reset.expiresAt < Date.now()) {
            return res.status(400).json({ error: 'Reset link is invalid or has expired.' });
        }
        const password_hash = await bcrypt.hash(password, 10);
        await db.collection('users').doc(reset.userId).update({ password_hash });
        await resetDoc.ref.delete();
        res.json({ message: 'Password updated. You can now log in.' });
    } catch (err) {
        console.error('Reset password error:', err);
        res.status(500).json({ error: 'Failed to reset password.' });
    }
});

// ── HOMEOWNER: GET THEIR LEADS ────────────────────────────────────────────────
app.get('/api/homeowner/leads/:userId', requireAuth, async (req, res) => {
    if (req.user.userId !== req.params.userId) return res.status(403).json({ error: 'Forbidden' });
    try {
        const snap = await db.collection('leads')
            .where('userId', '==', req.params.userId)
            .get();

        const leads = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        leads.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));

        // Attach job_id for any lead that already has a linked job, so the
        // homeowner can fetch shared documents per-job without a second roundtrip.
        const matchedLeadIds = leads.filter(l => l.status && l.status !== 'New' && l.status !== 'Open').map(l => l.id);
        if (matchedLeadIds.length) {
            const jobsByLead = new Map();
            await Promise.all(matchedLeadIds.map(async (leadId) => {
                const js = await db.collection('jobs').where('lead_id', '==', leadId).limit(1).get();
                if (!js.empty) jobsByLead.set(leadId, js.docs[0].id);
            }));
            leads.forEach(l => { if (jobsByLead.has(l.id)) l.job_id = jobsByLead.get(l.id); });
        }

        res.json(leads);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch your requests.' });
    }
});

// Resolve the parties on a lead from the perspective of `userId`.
// Returns { lead, leadId, counterpartId } or throws { status, message }.
async function resolveLeadParties(leadId, userId) {
    const leadDoc = await db.collection('leads').doc(leadId).get();
    if (!leadDoc.exists) throw { status: 404, message: 'Lead not found.' };
    const lead = leadDoc.data();

    const homeownerId = lead.userId || null;
    const contractorId = lead.assigned_contractor_id || null;

    let counterpartId = null;
    if (userId === homeownerId) counterpartId = contractorId;
    else if (userId === contractorId) counterpartId = homeownerId;
    else throw { status: 403, message: 'You are not a party to this conversation.' };

    return { lead, leadId, homeownerId, contractorId, counterpartId };
}

// Enrich messages that reference a photo attachment with a fresh signed URL.
// Signed URLs expire, so we mint them at read-time rather than store them.
async function attachPhotoUrls(messages) {
    const withAttachments = messages.filter(m => m.attachment_doc_id);
    if (!withAttachments.length || !bucket) return;
    const docMap = new Map();
    await Promise.all(withAttachments.map(async (m) => {
        if (docMap.has(m.attachment_doc_id)) return;
        try {
            const docSnap = await db.collection('job_documents').doc(m.attachment_doc_id).get();
            if (!docSnap.exists) { docMap.set(m.attachment_doc_id, null); return; }
            const docData = docSnap.data();
            const [url] = await bucket.file(docData.storage_path)
                .getSignedUrl({ action: 'read', expires: Date.now() + 60 * 60 * 1000 });
            docMap.set(m.attachment_doc_id, {
                url,
                mime: docData.mime,
                original_name: docData.original_name
            });
        } catch {
            docMap.set(m.attachment_doc_id, null);
        }
    }));
    messages.forEach(m => {
        if (!m.attachment_doc_id) return;
        const info = docMap.get(m.attachment_doc_id);
        if (info) {
            m.attachment_url = info.url;
            m.attachment_mime = info.mime;
            m.attachment_name = info.original_name;
        }
    });
}

// ── MESSAGES: GET FOR A LEAD ──────────────────────────────────────────────────
app.get('/api/messages/:leadId', requireAuth, async (req, res) => {
    try {
        await resolveLeadParties(req.params.leadId, req.user.userId);

        const snap = await db.collection('messages')
            .where('lead_id', '==', req.params.leadId)
            .get();

        const messages = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        messages.sort((a, b) => (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0));
        await attachPhotoUrls(messages);
        res.json(messages);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch messages.' });
    }
});

// ── MESSAGES: PHONE-NUMBER FILTER ─────────────────────────────────────────────
// Matches any run starting with + or digit, made up of digits plus common
// phone separators (-, ., space, parens). If the run contains 7+ digits, it
// looks enough like a phone number to block. Tuned to ignore ZIPs (5),
// house numbers (3-4), years (4), and quote amounts.
function containsPhoneNumber(text) {
    const candidates = String(text || '').match(/[+\d][\d\s.()-]{6,}/g) || [];
    for (const c of candidates) {
        const digitCount = (c.match(/\d/g) || []).length;
        if (digitCount >= 7) return true;
    }
    return false;
}

// ── MESSAGES: SEND ────────────────────────────────────────────────────────────
app.post('/api/messages', requireAuth, async (req, res) => {
    const { lead_id, body, attachment_doc_id } = req.body;
    const trimmedBody = String(body || '').trim();
    if (!lead_id) {
        return res.status(400).json({ error: 'lead_id is required.' });
    }
    if (!trimmedBody && !attachment_doc_id) {
        return res.status(400).json({ error: 'Message body or a photo is required.' });
    }
    if (trimmedBody && containsPhoneNumber(trimmedBody)) {
        return res.status(422).json({
            error: 'PHONE_BLOCKED',
            message: "Keep contact details on-platform until you've met. Sharing phone numbers here puts both sides at risk if something goes wrong."
        });
    }
    try {
        const { counterpartId } = await resolveLeadParties(lead_id, req.user.userId);
        if (!counterpartId) {
            const role = req.user.role === 'contractor' ? 'homeowner' : 'contractor';
            return res.status(409).json({ error: `No ${role} on the other side of this conversation yet.` });
        }

        // If an attachment is referenced, verify it exists on the same project
        // the lead is bound to. Stops a malicious client from attaching someone
        // else's photo to a message in our thread.
        let attachmentDocId = null;
        if (attachment_doc_id) {
            const docSnap = await db.collection('job_documents').doc(attachment_doc_id).get();
            if (!docSnap.exists) return res.status(400).json({ error: 'Attached photo not found.' });
            const docData = docSnap.data();
            if (docData.lead_id !== lead_id) {
                return res.status(403).json({ error: 'Attachment does not belong to this conversation.' });
            }
            // Block pending uploads — the /complete handshake must run first so we
            // know the bytes actually landed in Storage.
            if (docData.status === 'pending') {
                return res.status(409).json({ error: 'Upload is still finishing — try again in a moment.' });
            }
            attachmentDocId = attachment_doc_id;
        }

        const msgPayload = {
            lead_id,
            sender_id: req.user.userId,
            receiver_id: counterpartId,
            body: trimmedBody,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        };
        if (attachmentDocId) msgPayload.attachment_doc_id = attachmentDocId;

        const msgRef = await db.collection('messages').add(msgPayload);
        res.status(201).json({ message: 'Message sent', messageId: msgRef.id });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error(err);
        res.status(500).json({ error: 'Failed to send message.' });
    }
});

async function postSystemMessage(leadId, body) {
    return db.collection('messages').add({
        lead_id: leadId,
        sender_id: 'system',
        receiver_id: null,
        body,
        is_system: true,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
}

async function getContractorName(contractorUserId) {
    const userDoc = await db.collection('users').doc(contractorUserId).get();
    if (userDoc.exists && userDoc.data().name) return userDoc.data().name;

    const contractorSnap = await db.collection('contractors')
        .where('userId', '==', contractorUserId)
        .limit(1)
        .get();
    if (!contractorSnap.empty) return contractorSnap.docs[0].data().name || null;

    return null;
}

async function createClientAndJobFromLead(leadId, leadData, contractorUserId) {
    let clientId = null;
    if (leadData.email) {
        const clientSnap = await db.collection('clients')
            .where('contractor_user_id', '==', contractorUserId)
            .where('email', '==', leadData.email)
            .get();

        if (!clientSnap.empty) {
            clientId = clientSnap.docs[0].id;
        }
    }

    if (!clientId) {
        const clientRef = await db.collection('clients').add({
            contractor_user_id: contractorUserId,
            name: leadData.name,
            email: leadData.email || null,
            phone: leadData.phone || null,
            address: leadData.zip_code || null,
            notes: 'From Lead',
            status: 'Active',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
        clientId = clientRef.id;
    }

    const jobRef = await db.collection('jobs').add({
        contractor_user_id: contractorUserId,
        client_id: clientId,
        lead_id: leadId,
        homeowner_user_id: leadData.userId || null,
        title: leadData.job_title || leadData.service,
        description: leadData.description || null,
        stage: 'New',
        trade: leadData.service,
        priority: leadData.urgency === 'ASAP' ? 'Urgent' : 'Normal',
        position: 0,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return { clientId, jobId: jobRef.id };
}

// ── LEADS: HOMEOWNER CREATES A NEW REQUEST ───────────────────────────────────
// Used by an already-signed-in homeowner from the dashboard. The intake-funnel
// uses /api/auth/register/homeowner for fresh signups; this is the equivalent
// path when the account already exists.
app.post('/api/leads', requireAuth, async (req, res) => {
    if (req.user.role !== 'homeowner') {
        return res.status(403).json({ error: 'Only homeowners can submit new requests.' });
    }
    const {
        service, job_title, description, urgency, property_type,
        home_size, budget_range, zip_code, photo_url, availability,
        phone
    } = req.body || {};

    if (!service) {
        return res.status(400).json({ error: 'Service is required.' });
    }

    try {
        const userDoc = await db.collection('users').doc(req.user.userId).get();
        if (!userDoc.exists) return res.status(404).json({ error: 'Account not found.' });
        const user = userDoc.data();

        const leadRef = await db.collection('leads').add({
            userId: req.user.userId,
            name: user.name,
            email: user.email,
            phone: phone || user.phone || null,
            service,
            job_title: job_title || null,
            description: description || null,
            urgency: urgency || null,
            property_type: property_type || null,
            home_size: home_size || null,
            budget_range: budget_range || null,
            zip_code: zip_code || null,
            photo_url: photo_url || null,
            availability: availability || null,
            status: 'New',
            assigned_contractor_id: null,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        res.status(201).json({ message: 'Request submitted!', leadId: leadRef.id });
    } catch (err) {
        console.error('Create lead error:', err);
        res.status(500).json({ error: 'Failed to submit request.' });
    }
});

// ── LEADS: GET ALL OPEN (contractor browse) ───────────────────────────────────
app.get('/api/leads', requireAuth, async (req, res) => {
    if (req.user.role !== 'contractor') return res.status(403).json({ error: 'Forbidden' });
    try {
        const snap = await db.collection('leads')
            .where('status', 'in', ['New', 'Open'])
            .get();

        const leads = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        leads.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
        res.json(leads);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch leads.' });
    }
});

// Ensure a /homeowners/{userId} record exists with an access_token. Idempotent —
// safe to call repeatedly; existing tokens are preserved so old magic links keep working.
async function ensureHomeownerRecord(userId, seed = {}) {
    if (!userId) return null;
    const ref = db.collection('homeowners').doc(userId);
    const doc = await ref.get();
    if (doc.exists) {
        const data = doc.data();
        if (data.access_token) return { ...data, id: userId };
        // Backfill access_token if missing.
        const access_token = crypto.randomUUID();
        await ref.update({ access_token, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
        return { ...data, id: userId, access_token };
    }
    const access_token = crypto.randomUUID();
    const payload = {
        name: seed.name || null,
        email: seed.email || null,
        phone: seed.phone || null,
        address: seed.address || null,
        access_token,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };
    await ref.set(payload);
    return { ...payload, id: userId, access_token };
}

// ── LEADS: ACCEPT (contractor claims lead) ────────────────────────────────────
app.post('/api/leads/:id/accept', requireAuth, async (req, res) => {
    const contractor_user_id = req.user.userId;
    if (req.user.role !== 'contractor') return res.status(403).json({ error: 'Forbidden' });

    try {
        const contractorName = await getContractorName(contractor_user_id);
        const leadRef = db.collection('leads').doc(req.params.id);
        const result = await db.runTransaction(async (transaction) => {
            const leadDoc = await transaction.get(leadRef);
            if (!leadDoc.exists) {
                throw { status: 404, message: 'Lead not found.' };
            }
            const leadData = leadDoc.data();
            if (leadData.status !== 'New' && leadData.status !== 'Open') {
                throw { status: 400, message: 'Lead is no longer available.' };
            }

            transaction.update(leadRef, {
                status: 'Matched',
                assigned_contractor_id: contractor_user_id,
                contractor_name: contractorName,
                responded_at: admin.firestore.FieldValue.serverTimestamp()
            });

            return leadData;
        });

        const { clientId, jobId } = await createClientAndJobFromLead(req.params.id, result, contractor_user_id);

        // Ensure homeowner has an access_token, then email a magic link to their shared space.
        let magicLinkUrl = null;
        if (result.userId) {
            const homeowner = await ensureHomeownerRecord(result.userId, {
                name: result.name,
                email: result.email,
                phone: result.phone,
                address: result.zip_code
            });
            magicLinkUrl = buildMagicLinkUrl(homeowner.access_token);
            // Fire and forget; don't block the response on email delivery.
            sendMagicLink({
                to: result.email,
                homeownerName: result.name,
                contractorName,
                projectTitle: result.job_title || result.service,
                magicLinkUrl
            }).catch(err => console.error('sendMagicLink failed:', err));
        }

        res.json({ message: 'Lead accepted!', jobId, clientId, magicLinkUrl });
    } catch (err) {
        if (err.status) {
            return res.status(err.status).json({ error: err.message });
        }
        console.error(err);
        res.status(500).json({ error: 'Failed to accept lead.' });
    }
});

// ── LEADS: DECLINE (contractor passes on lead) ────────────────────────────────
app.post('/api/leads/:id/decline', requireAuth, async (req, res) => {
    if (req.user.role !== 'contractor') return res.status(403).json({ error: 'Forbidden' });
    try {
        const leadRef = db.collection('leads').doc(req.params.id);
        await db.runTransaction(async (transaction) => {
            const leadDoc = await transaction.get(leadRef);
            if (!leadDoc.exists) throw { status: 404, message: 'Lead not found.' };
            const leadData = leadDoc.data();
            if (leadData.status !== 'New' && leadData.status !== 'Open') {
                throw { status: 400, message: 'Lead is no longer available.' };
            }
            transaction.update(leadRef, {
                status: 'declined',
                declined_by: req.user.userId,
                responded_at: admin.firestore.FieldValue.serverTimestamp()
            });
        });
        res.json({ message: 'Lead declined.' });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('decline lead error:', err);
        res.status(500).json({ error: 'Failed to decline lead.' });
    }
});

// ── AUTH: MAGIC-LINK EXCHANGE ─────────────────────────────────────────────────
// Homeowner clicks the magic link in their email, lands on project.html, which
// POSTs the token here to exchange for a JWT scoped to their user.
app.post('/api/auth/magic-link', authLimiter, async (req, res) => {
    const { token } = req.body || {};
    if (!token || typeof token !== 'string') {
        return res.status(400).json({ error: 'Missing token.' });
    }
    try {
        const snap = await db.collection('homeowners').where('access_token', '==', token).limit(1).get();
        if (snap.empty) {
            return res.status(401).json({ error: 'This link is no longer valid.' });
        }
        const homeownerDoc = snap.docs[0];
        const userId = homeownerDoc.id;
        const homeowner = homeownerDoc.data();

        const userDoc = await db.collection('users').doc(userId).get();
        const name = userDoc.exists ? userDoc.data().name : homeowner.name;

        const jwtToken = jwt.sign({ userId, role: 'homeowner' }, JWT_SECRET, { expiresIn: '30d' });
        res.json({
            token: jwtToken,
            userId,
            role: 'homeowner',
            name: name || 'Homeowner'
        });
    } catch (err) {
        console.error('magic-link exchange error:', err);
        res.status(500).json({ error: 'Could not verify this link.' });
    }
});

// ── CONTRACTOR CONVERSATIONS ──────────────────────────────────────────────────
// Every lead the authenticated contractor has been assigned to, with last-message
// preview + unread count.
// ── CONTRACTOR NOTIFICATIONS ─────────────────────────────────────────────────
// Aggregates recent activity for the contractor's bell popup: unread messages,
// new pending leads (last 7 days), and pending appointment proposals from the
// homeowner. Returned items have a stable shape so the client renders them as
// a list and links to the right surface.
app.get('/api/contractor/notifications', requireAuth, async (req, res) => {
    if (req.user.role !== 'contractor') return res.status(403).json({ error: 'Forbidden' });
    const me = req.user.userId;
    try {
        const items = [];

        // 1) Unread messages directed at this contractor.
        const msgSnap = await db.collection('messages')
            .where('receiver_id', '==', me)
            .get();
        const unreadByLead = new Map();
        msgSnap.docs.forEach(d => {
            const m = d.data();
            if (m.read_at) return;
            if (m.is_system) return;
            const lid = m.lead_id;
            const cur = unreadByLead.get(lid);
            const ts = m.createdAt?.toMillis?.() || (m.createdAt?._seconds || 0) * 1000;
            if (!cur || ts > cur.ts) unreadByLead.set(lid, { ts, body: m.body, sender: m.sender_id });
        });
        if (unreadByLead.size) {
            const leadIds = [...unreadByLead.keys()];
            const leadDocs = await Promise.all(leadIds.map(id => db.collection('leads').doc(id).get()));
            leadDocs.forEach(doc => {
                if (!doc.exists) return;
                const lead = doc.data();
                const meta = unreadByLead.get(doc.id);
                items.push({
                    id: 'msg-' + doc.id,
                    type: 'message',
                    title: (lead.name || 'Customer') + ' sent a message',
                    sub: meta.body ? (meta.body.length > 80 ? meta.body.slice(0, 80) + '…' : meta.body) : '(photo)',
                    ts: meta.ts,
                    unread: true,
                    lead_id: doc.id
                });
            });
        }

        // 2) Recent unassigned pending leads (last 7 days).
        const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const leadSnap = await db.collection('leads').where('status', 'in', ['New', 'Open']).get();
        leadSnap.docs.forEach(d => {
            const lead = d.data();
            const ts = lead.createdAt?.toMillis?.() || (lead.createdAt?._seconds || 0) * 1000;
            if (ts < cutoff) return;
            if (lead.assigned_contractor_id) return;
            items.push({
                id: 'lead-' + d.id,
                type: 'lead',
                title: 'New lead: ' + (lead.job_title || lead.service || 'Project'),
                sub: (lead.description ? (lead.description.slice(0, 80) + (lead.description.length > 80 ? '…' : '')) : 'Tap to review.'),
                ts,
                unread: true,
                lead_id: d.id
            });
        });

        // 3) Pending appointment proposals from the homeowner side.
        const apptSnap = await db.collection('appointments')
            .where('contractor_user_id', '==', me)
            .where('status', '==', 'proposed')
            .get();
        apptSnap.docs.forEach(d => {
            const a = d.data();
            if (String(a.proposed_by) === String(me)) return; // I proposed, no need to notify me
            const when = a.scheduled_at?.toMillis?.() || (a.scheduled_at?._seconds || 0) * 1000;
            const ts = a.createdAt?.toMillis?.() || (a.createdAt?._seconds || 0) * 1000;
            items.push({
                id: 'appt-' + d.id,
                type: 'appointment',
                title: 'Meeting time proposed',
                sub: when ? new Date(when).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Pick a time to confirm',
                ts,
                unread: true,
                lead_id: a.lead_id
            });
        });

        items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        const limited = items.slice(0, 12);
        const unreadCount = items.filter(i => i.unread).length;
        res.json({ items: limited, unread_count: unreadCount });
    } catch (err) {
        console.error('notifications error:', err);
        res.status(500).json({ error: 'Failed to load notifications.' });
    }
});

// ── CLIENTS: LIST ─────────────────────────────────────────────────────────────
app.get('/api/clients', requireAuth, async (req, res) => {
    const contractor_id = req.user.userId;
    try {
        const snap = await db.collection('clients')
            .where('contractor_user_id', '==', contractor_id)
            .get();

        const clients = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        clients.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
        res.json(clients);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch clients.' });
    }
});

// ── CLIENTS: CREATE ───────────────────────────────────────────────────────────
app.post('/api/clients', requireAuth, async (req, res) => {
    const { name, email, phone, address, notes, status } = req.body;
    const contractor_user_id = req.user.userId;
    if (!name) {
        return res.status(400).json({ error: 'name is required.' });
    }
    try {
        const ref = await db.collection('clients').add({
            contractor_user_id, name,
            email:   email   || null,
            phone:   phone   || null,
            address: address || null,
            notes:   notes   || null,
            status:  status  || 'Active',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
        res.status(201).json({ message: 'Client created', clientId: ref.id });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to create client.' });
    }
});

// ── CLIENTS: UPDATE ───────────────────────────────────────────────────────────
app.put('/api/clients/:id', requireAuth, async (req, res) => {
    const { name, email, phone, address, notes, status } = req.body;
    const contractor_user_id = req.user.userId;
    try {
        const ref = db.collection('clients').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists || doc.data().contractor_user_id !== contractor_user_id) {
            return res.status(403).json({ error: 'Not authorized.' });
        }
        await ref.update({ name, email: email||null, phone: phone||null, address: address||null, notes: notes||null, status: status||'Active' });
        res.json({ message: 'Client updated' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update client.' });
    }
});

// ── CLIENTS: DELETE ───────────────────────────────────────────────────────────
app.delete('/api/clients/:id', requireAuth, async (req, res) => {
    const contractor_user_id = req.user.userId;
    try {
        const ref = db.collection('clients').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists || doc.data().contractor_user_id !== contractor_user_id) {
            return res.status(403).json({ error: 'Not authorized.' });
        }
        await ref.delete();
        res.json({ message: 'Client deleted' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to delete client.' });
    }
});

// ── JOBS: LIST ────────────────────────────────────────────────────────────────
app.get('/api/jobs', requireAuth, async (req, res) => {
    const contractor_id = req.user.userId;
    try {
        const snap = await db.collection('jobs')
            .where('contractor_user_id', '==', contractor_id)
            .get();

        const jobs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        jobs.sort((a, b) => (a.position || 0) - (b.position || 0));
        res.json(jobs);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch jobs.' });
    }
});

// ── JOBS: CREATE ──────────────────────────────────────────────────────────────
app.post('/api/jobs', requireAuth, async (req, res) => {
    const { client_id, title, description, stage, value, due_date, trade, priority } = req.body;
    const contractor_user_id = req.user.userId;
    if (!title) {
        return res.status(400).json({ error: 'title is required.' });
    }
    try {
        const ref = await db.collection('jobs').add({
            contractor_user_id,
            client_id:   client_id   || null,
            title,
            description: description || null,
            stage:       stage       || 'New',
            value:       value       || null,
            due_date:    due_date    || null,
            trade:       trade       || null,
            priority:    priority    || 'Normal',
            position:    0,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        res.status(201).json({ message: 'Job created', jobId: ref.id });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to create job.' });
    }
});

// ── JOBS: UPDATE ──────────────────────────────────────────────────────────────
app.put('/api/jobs/:id', requireAuth, async (req, res) => {
    const { title, description, stage, value, due_date, trade, priority, client_id, position } = req.body;
    const contractor_user_id = req.user.userId;
    if (!title) {
        return res.status(400).json({ error: 'title is required.' });
    }
    try {
        const ref = db.collection('jobs').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists || doc.data().contractor_user_id !== contractor_user_id) {
            return res.status(403).json({ error: 'Not authorized.' });
        }
        await ref.update({
            title, description: description||null, stage: stage||'New',
            value: value||null, due_date: due_date||null, trade: trade||null,
            priority: priority||'Normal', client_id: client_id||null,
            position: position||0,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        res.json({ message: 'Job updated' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update job.' });
    }
});

// ── JOBS: STAGE UPDATE (kanban drag) ─────────────────────────────────────────
app.patch('/api/jobs/:id/stage', requireAuth, async (req, res) => {
    const { stage, position } = req.body;
    const validStages = ['New', 'Scheduled', 'In Progress', 'Completed', 'Invoiced'];
    if (!validStages.includes(stage)) {
        return res.status(400).json({ error: 'Invalid stage.' });
    }
    try {
        const ref = db.collection('jobs').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists || doc.data().contractor_user_id !== req.user.userId) {
            return res.status(403).json({ error: 'Not authorized.' });
        }
        const job = doc.data();
        await ref.update({
            stage,
            position: position || 0,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        if (job.lead_id) {
            const customerStatus = stage === 'Completed' || stage === 'Invoiced' ? 'Complete' : stage;
            await db.collection('leads').doc(job.lead_id).update({
                status: customerStatus,
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            });
        }
        res.json({ message: 'Stage updated' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update stage.' });
    }
});

// ── JOBS: ASSIGNEE UPDATE (kanban crew chip) ─────────────────────────────────
app.patch('/api/jobs/:id/assignee', requireAuth, async (req, res) => {
    const { assignee_id } = req.body;
    if (assignee_id !== null && typeof assignee_id !== 'string') {
        return res.status(400).json({ error: 'assignee_id must be a string or null.' });
    }
    try {
        const ref = db.collection('jobs').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists || doc.data().contractor_user_id !== req.user.userId) {
            return res.status(403).json({ error: 'Not authorized.' });
        }

        let assignee_name = null;
        if (assignee_id) {
            const empDoc = await db.collection('employees').doc(assignee_id).get();
            if (!empDoc.exists || empDoc.data().contractor_id !== req.user.userId) {
                return res.status(404).json({ error: 'Crew member not found.' });
            }
            assignee_name = empDoc.data().name || null;
        }

        await ref.update({
            assignee_id: assignee_id || null,
            assignee_name,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        res.json({ message: 'Assignee updated', assignee_id: assignee_id || null, assignee_name });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update assignee.' });
    }
});

// ── JOBS: DELETE ──────────────────────────────────────────────────────────────
app.delete('/api/jobs/:id', requireAuth, async (req, res) => {
    const contractor_user_id = req.user.userId;
    try {
        const ref = db.collection('jobs').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists || doc.data().contractor_user_id !== contractor_user_id) {
            return res.status(403).json({ error: 'Not authorized.' });
        }
        await ref.delete();
        res.json({ message: 'Job deleted' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to delete job.' });
    }
});

// ── APPOINTMENTS ──────────────────────────────────────────────────────────────
// Site-visit / work appointments scheduled between a homeowner and a contractor
// after a lead is accepted. Either party can read; homeowner proposes, contractor
// confirms / declines / counter-proposes; either side can cancel.

const APPT_STATUSES = ['proposed', 'confirmed', 'declined', 'cancelled'];
const APPT_TYPES = ['site_visit', 'work'];

function formatApptForMessage(scheduledAt) {
    const d = new Date(scheduledAt);
    if (Number.isNaN(d.getTime())) return scheduledAt;
    return d.toLocaleString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric',
        hour: 'numeric', minute: '2-digit'
    });
}

// Create an appointment. Accepts either a single `scheduled_at` (legacy /
// homeowner-side counter-proposals) or a `proposed_slots` array (1-3 candidate
// times) when the contractor offers multiple options for the homeowner to pick.
app.post('/api/appointments', requireAuth, async (req, res) => {
    const { lead_id, scheduled_at, proposed_slots, duration_minutes, type, notes } = req.body;
    if (!lead_id) {
        return res.status(400).json({ error: 'lead_id is required.' });
    }

    // Normalize input: either explicit slots array, or single scheduled_at.
    let rawSlots = [];
    if (Array.isArray(proposed_slots) && proposed_slots.length) {
        rawSlots = proposed_slots;
    } else if (scheduled_at) {
        rawSlots = [{ scheduled_at, duration_minutes }];
    } else {
        return res.status(400).json({ error: 'scheduled_at or proposed_slots is required.' });
    }
    if (rawSlots.length > 3) {
        return res.status(400).json({ error: 'Offer at most 3 candidate times.' });
    }

    const normalizedSlots = [];
    for (const s of rawSlots) {
        const when = new Date(s && s.scheduled_at);
        if (Number.isNaN(when.getTime())) {
            return res.status(400).json({ error: 'A proposed time is not a valid date.' });
        }
        if (when.getTime() < Date.now() - 5 * 60 * 1000) {
            return res.status(400).json({ error: 'All proposed times must be in the future.' });
        }
        const dur = Number(s && s.duration_minutes) > 0
            ? Number(s.duration_minutes)
            : (Number(duration_minutes) > 0 ? Number(duration_minutes) : 60);
        normalizedSlots.push({
            scheduled_at: admin.firestore.Timestamp.fromDate(when),
            duration_minutes: dur
        });
    }
    const apptType = APPT_TYPES.includes(type) ? type : 'site_visit';

    try {
        const { lead, homeownerId, contractorId } = await resolveLeadParties(lead_id, req.user.userId);
        if (!homeownerId || !contractorId) {
            return res.status(409).json({ error: 'This conversation is not yet matched to both parties.' });
        }

        const jobSnap = await db.collection('jobs')
            .where('contractor_user_id', '==', contractorId)
            .where('lead_id', '==', lead_id)
            .limit(1).get();
        const jobId = jobSnap.empty ? null : jobSnap.docs[0].id;

        const ref = await db.collection('appointments').add({
            lead_id,
            job_id: jobId,
            contractor_user_id: contractorId,
            homeowner_user_id: homeownerId,
            proposed_by: req.user.userId,
            proposer_role: req.user.role,
            // First slot mirrored for legacy single-slot readers.
            scheduled_at: normalizedSlots[0].scheduled_at,
            duration_minutes: normalizedSlots[0].duration_minutes,
            proposed_slots: normalizedSlots,
            confirmed_slot_index: null,
            type: apptType,
            status: 'proposed',
            notes: notes ? String(notes).trim().slice(0, 500) : null,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const proposerName = req.user.role === 'contractor'
            ? (await getContractorName(req.user.userId)) || 'Contractor'
            : (lead.name || 'Customer');
        const visitLabel = apptType === 'site_visit' ? 'site visit' : 'work session';
        const msgBody = normalizedSlots.length === 1
            ? `${proposerName} proposed a ${visitLabel} for ${formatApptForMessage(normalizedSlots[0].scheduled_at.toDate())}.`
            : `${proposerName} proposed ${normalizedSlots.length} candidate times — pick the one that works:\n` +
              normalizedSlots.map(s => '• ' + formatApptForMessage(s.scheduled_at.toDate())).join('\n');
        await postSystemMessage(lead_id, msgBody);

        res.status(201).json({ message: 'Appointment proposed', appointmentId: ref.id });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('create appointment error:', err);
        res.status(500).json({ error: 'Failed to create appointment.' });
    }
});

// List appointments — filter by lead_id (both parties) or by current user's role.
app.get('/api/appointments', requireAuth, async (req, res) => {
    const { lead_id } = req.query;
    try {
        let snap;
        if (lead_id) {
            await resolveLeadParties(lead_id, req.user.userId);
            snap = await db.collection('appointments').where('lead_id', '==', lead_id).get();
        } else if (req.user.role === 'contractor') {
            snap = await db.collection('appointments').where('contractor_user_id', '==', req.user.userId).get();
        } else {
            snap = await db.collection('appointments').where('homeowner_user_id', '==', req.user.userId).get();
        }
        const appts = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        appts.sort((a, b) => {
            const at = a.scheduled_at?.toMillis?.() || 0;
            const bt = b.scheduled_at?.toMillis?.() || 0;
            return at - bt;
        });
        res.json(appts);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('list appointments error:', err);
        res.status(500).json({ error: 'Failed to fetch appointments.' });
    }
});

// Confirm / decline / cancel an appointment. For multi-slot proposals, the
// confirming party must include `slot_index` to lock in one of the offered times.
app.patch('/api/appointments/:id', requireAuth, async (req, res) => {
    const { status, slot_index } = req.body;
    if (!APPT_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'Invalid status.' });
    }
    try {
        const ref = db.collection('appointments').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists) return res.status(404).json({ error: 'Appointment not found.' });
        const appt = doc.data();
        const me = req.user.userId;
        const isHomeowner = appt.homeowner_user_id === me;
        const isContractor = appt.contractor_user_id === me;
        if (!isHomeowner && !isContractor) return res.status(403).json({ error: 'Not authorized.' });

        const update = {
            status,
            decidedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };

        if (status === 'confirmed') {
            if (appt.proposed_by === me) return res.status(403).json({ error: 'The other party must confirm this appointment.' });
            if (appt.status !== 'proposed') return res.status(400).json({ error: 'Only proposed appointments can be confirmed.' });

            const slots = Array.isArray(appt.proposed_slots) && appt.proposed_slots.length ? appt.proposed_slots : null;
            let chosenIdx = 0;
            if (slots && slots.length > 1) {
                if (typeof slot_index !== 'number' || slot_index < 0 || slot_index >= slots.length) {
                    return res.status(400).json({ error: 'Pick one of the proposed times to confirm.' });
                }
                chosenIdx = slot_index;
            }
            update.confirmed_slot_index = chosenIdx;
            if (slots && slots[chosenIdx]) {
                update.scheduled_at = slots[chosenIdx].scheduled_at;
                update.duration_minutes = slots[chosenIdx].duration_minutes;
            }
        }
        if (status === 'declined') {
            if (appt.proposed_by === me) return res.status(403).json({ error: 'You can cancel a proposal you made; only the other party can decline it.' });
            if (appt.status !== 'proposed') return res.status(400).json({ error: 'Only proposed appointments can be declined.' });
        }
        if (status === 'cancelled' && !['proposed', 'confirmed'].includes(appt.status)) {
            return res.status(400).json({ error: 'Already finalized.' });
        }

        await ref.update(update);

        // Mirror confirmed site visits onto the job: stage = Scheduled, due_date = scheduled_at.
        if (status === 'confirmed' && appt.job_id) {
            const confirmedTs = update.scheduled_at || appt.scheduled_at;
            const when = confirmedTs?.toDate?.() || null;
            const jobUpdate = { stage: 'Scheduled', updatedAt: admin.firestore.FieldValue.serverTimestamp() };
            if (when) jobUpdate.due_date = admin.firestore.Timestamp.fromDate(when);
            await db.collection('jobs').doc(appt.job_id).update(jobUpdate);
            if (appt.lead_id) {
                await db.collection('leads').doc(appt.lead_id).update({
                    status: 'Scheduled',
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }
        }

        const confirmedTs = update.scheduled_at || appt.scheduled_at;
        const when = confirmedTs?.toDate?.() || null;
        const whenStr = when ? formatApptForMessage(when) : '(time TBD)';
        const verb = status === 'confirmed' ? 'confirmed' : status === 'declined' ? 'declined' : 'cancelled';
        await postSystemMessage(appt.lead_id, `Visit ${verb} for ${whenStr}.`);

        res.json({ message: 'Appointment updated' });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('update appointment error:', err);
        res.status(500).json({ error: 'Failed to update appointment.' });
    }
});

// ── INVOICES: LIST ────────────────────────────────────────────────────────────
app.get('/api/invoices', requireAuth, async (req, res) => {
    const contractor_id = req.user.userId;
    try {
        const snap = await db.collection('invoices')
            .where('contractor_user_id', '==', contractor_id)
            .orderBy('createdAt', 'desc')
            .get();

        const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        res.json(invoices);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch invoices.' });
    }
});

// ── SUBSCRIPTIONS: GET ────────────────────────────────────────────────────────
app.get('/api/subscriptions/:userId', requireAuth, async (req, res) => {
    if (req.user.userId !== req.params.userId) return res.status(403).json({ error: 'Forbidden' });
    try {
        const doc = await db.collection('users').doc(req.params.userId).get();
        if (!doc.exists) return res.status(404).json({ error: 'User not found.' });
        res.json(doc.data().subscription || {});
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch subscription.' });
    }
});

// ── SHARED DOCUMENTS (per job) ────────────────────────────────────────────────
const ALLOWED_DOC_MIMES = new Set([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/plain', 'text/csv',
    'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif'
]);
const MAX_DOC_BYTES = 15 * 1024 * 1024;
const DOC_CATEGORIES = ['Receipt', 'Invoice', 'Plan', 'Permit', 'Photo', 'Other'];
// Homeowners can share the same file types as contractors via chat.
const HOMEOWNER_ALLOWED_MIMES = ALLOWED_DOC_MIMES;

async function getJobForParticipant(jobId, userId) {
    const jobDoc = await db.collection('jobs').doc(jobId).get();
    if (!jobDoc.exists) {
        console.warn('[project access] job not found', { jobId, userId });
        throw { status: 404, message: 'Project not found.' };
    }
    const job = jobDoc.data();
    let role = null;
    if (job.contractor_user_id === userId) role = 'contractor';
    else if (job.homeowner_user_id === userId) role = 'homeowner';
    else if (job.lead_id) {
        const leadDoc = await db.collection('leads').doc(job.lead_id).get();
        if (leadDoc.exists && leadDoc.data().userId === userId) role = 'homeowner';
    }
    if (!role) {
        console.warn('[project access] denied', {
            jobId, userId,
            job_contractor: job.contractor_user_id,
            job_homeowner:  job.homeowner_user_id,
            job_lead_id:    job.lead_id
        });
        throw { status: 403, message: "You don't have access to this project." };
    }
    return { job, jobId, role };
}

async function attachSignedUrls(docs, ttlMs = 60 * 60 * 1000) {
    const expires = Date.now() + ttlMs;
    await Promise.all(docs.map(async (d) => {
        if (!d.storage_path) { d.download_url = null; return; }
        try {
            const [url] = await bucket.file(d.storage_path).getSignedUrl({ action: 'read', expires });
            d.download_url = url;
        } catch {
            d.download_url = null;
        }
    }));
}

// ── DIAGNOSTICS: STORAGE ─────────────────────────────────────────────────────
// Auth-required, contractor-only. Returns the bucket probe result + a live write/read
// round-trip so we can tell instantly whether uploads are broken because storage isn't
// configured, the bucket doesn't exist, the service account lacks permission, or
// something else. Call once and read the JSON to diagnose upload issues.
app.get('/api/diagnostics/storage', requireAuth, async (req, res) => {
    if (req.user.role !== 'contractor') return res.status(403).json({ error: 'Forbidden' });
    const result = {
        configured: !!bucket,
        bucket: bucketStatus,
        candidates: candidateBuckets,
    };
    if (!bucket) return res.json({ ...result, ok: false });
    const probePath = `diagnostics/${Date.now()}-${Math.random().toString(36).slice(2)}.txt`;
    try {
        await bucket.file(probePath).save(Buffer.from('ok'), { contentType: 'text/plain', resumable: false });
        const [url] = await bucket.file(probePath).getSignedUrl({
            action: 'read',
            expires: Date.now() + 60 * 1000,
        });
        // Clean up but don't fail the diagnostic if delete throws.
        bucket.file(probePath).delete().catch(() => {});
        return res.json({ ...result, ok: true, canWrite: true, canSign: !!url });
    } catch (err) {
        return res.json({
            ...result,
            ok: false,
            canWrite: false,
            error: err.code || err.message || 'unknown',
        });
    }
});

// ── SIGNED-URL UPLOAD: MINT ──────────────────────────────────────────────────
// Step 1 of the direct-to-Storage upload flow. The browser sends the file name,
// MIME, and size; we authorize, create a pending job_documents row, and return a
// V4 PUT URL the browser can upload to directly. This bypasses Vercel's 4.5 MB
// request-body ceiling and the serverless streaming-through-busboy fragility.
app.post('/api/jobs/:jobId/documents/upload-url', requireAuth, async (req, res) => {
    if (!bucket) {
        return res.status(503).json({
            error: 'Document storage is not configured yet.',
            detail: bucketStatus,
        });
    }
    const { filename, mime, size, category } = req.body || {};
    const cleanName = String(filename || 'document').trim();
    const cleanMime = String(mime || '').toLowerCase();
    const fileSize  = Number(size) || 0;

    if (!cleanName || !cleanMime) {
        return res.status(400).json({ error: 'filename and mime are required.' });
    }
    if (fileSize <= 0 || fileSize > MAX_DOC_BYTES) {
        return res.status(400).json({ error: `File size must be between 1 byte and ${MAX_DOC_BYTES / 1024 / 1024} MB.` });
    }

    let participant;
    try {
        participant = await getJobForParticipant(req.params.jobId, req.user.userId);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        return res.status(500).json({ error: 'Authorization failed.' });
    }

    const isHomeownerUpload = participant.role === 'homeowner';
    const allowed = isHomeownerUpload ? HOMEOWNER_ALLOWED_MIMES : ALLOWED_DOC_MIMES;
    if (!allowed.has(cleanMime)) {
        return res.status(400).json({
            error: isHomeownerUpload
                ? 'Only photos and common document types are accepted.'
                : 'File type not supported.'
        });
    }

    const safeName = cleanName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
    const storagePath = `job-documents/${participant.jobId}/${Date.now()}-${Math.random().toString(36).slice(2)}-${safeName}`;

    // Resolve category. Homeowner uploads are always 'Photo' regardless of input.
    let resolvedCategory;
    if (isHomeownerUpload) {
        resolvedCategory = 'Photo';
    } else {
        resolvedCategory = DOC_CATEGORIES.includes(category) ? category : 'Other';
    }

    try {
        let uploaderName;
        if (isHomeownerUpload) {
            const userDoc = await db.collection('users').doc(req.user.userId).get();
            uploaderName = userDoc.exists ? userDoc.data().name : 'Homeowner';
        } else {
            uploaderName = (await getContractorName(req.user.userId)) || 'Contractor';
        }

        // Pending row — the /complete call below flips it to ready.
        const docRef = await db.collection('job_documents').add({
            job_id: participant.jobId,
            lead_id: participant.job.lead_id || null,
            uploader_id: req.user.userId,
            uploader_role: participant.role,
            uploader_name: uploaderName,
            original_name: cleanName,
            mime: cleanMime,
            size: fileSize,
            storage_path: storagePath,
            category: resolvedCategory,
            status: 'pending',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const [uploadUrl] = await bucket.file(storagePath).getSignedUrl({
            version: 'v4',
            action: 'write',
            expires: Date.now() + 15 * 60 * 1000, // 15 min
            contentType: cleanMime,
        });

        res.status(201).json({
            id:           docRef.id,
            uploadUrl,
            method:       'PUT',
            headers:      { 'Content-Type': cleanMime },
            storage_path: storagePath,
            category:     resolvedCategory,
            expiresIn:    15 * 60,
        });
    } catch (err) {
        console.error('upload-url mint error:', err);
        res.status(500).json({ error: 'Could not prepare upload.' });
    }
});

// ── SIGNED-URL UPLOAD: COMPLETE ──────────────────────────────────────────────
// Step 2: the browser tells us the PUT to GCS finished. We verify the object
// exists, flip the doc row to ready, and return a fresh read URL the UI can
// render straight away.
app.post('/api/jobs/:jobId/documents/:docId/complete', requireAuth, async (req, res) => {
    if (!bucket) return res.status(503).json({ error: 'Document storage is not configured yet.' });

    let participant;
    try {
        participant = await getJobForParticipant(req.params.jobId, req.user.userId);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        return res.status(500).json({ error: 'Authorization failed.' });
    }

    const docRef = db.collection('job_documents').doc(req.params.docId);
    const docSnap = await docRef.get();
    if (!docSnap.exists) return res.status(404).json({ error: 'Pending document not found.' });
    const docData = docSnap.data();
    if (docData.job_id !== participant.jobId) return res.status(404).json({ error: 'Document not found.' });
    if (docData.uploader_id !== req.user.userId) return res.status(403).json({ error: 'Not your upload.' });

    try {
        const file = bucket.file(docData.storage_path);
        const [exists] = await file.exists();
        if (!exists) {
            // Garbage-collect the pending row so the user can retry cleanly.
            await docRef.delete().catch(() => {});
            return res.status(409).json({ error: 'Upload didn\'t finish. Please try again.' });
        }
        const [meta] = await file.getMetadata();
        const actualSize = Number(meta.size) || 0;

        await docRef.update({
            status: 'ready',
            size: actualSize,
            uploadedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        const [downloadUrl] = await file.getSignedUrl({
            action: 'read',
            expires: Date.now() + 60 * 60 * 1000,
        });

        res.json({
            id:           docRef.id,
            job_id:       participant.jobId,
            uploader_id:  req.user.userId,
            uploader_name: docData.uploader_name,
            uploader_role: participant.role,
            original_name: docData.original_name,
            category:     docData.category,
            size:         actualSize,
            mime:         docData.mime,
            download_url: downloadUrl,
        });
    } catch (err) {
        console.error('upload complete error:', err);
        res.status(500).json({ error: 'Could not finalize upload.' });
    }
});

app.get('/api/jobs/:jobId/documents', requireAuth, async (req, res) => {
    if (!bucket) return res.status(503).json({ error: 'Document storage is not configured yet.' });
    try {
        const { jobId } = await getJobForParticipant(req.params.jobId, req.user.userId);
        const snap = await db.collection('job_documents').where('job_id', '==', jobId).get();
        const docs = snap.docs
            .map(d => ({ id: d.id, ...d.data() }))
            // Pending docs are mid-upload; hide them from the list view until /complete fires.
            .filter(d => d.status !== 'pending');
        docs.sort((a, b) => {
            const am = a.createdAt?.toMillis?.() || (a.createdAt?._seconds || 0) * 1000;
            const bm = b.createdAt?.toMillis?.() || (b.createdAt?._seconds || 0) * 1000;
            return bm - am;
        });
        await attachSignedUrls(docs);
        res.json(docs);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('docs list error', err);
        res.status(500).json({ error: 'Failed to list documents.' });
    }
});

app.post('/api/jobs/:jobId/documents', requireAuth, async (req, res) => {
    if (!bucket) return res.status(503).json({ error: 'Document storage is not configured yet.' });

    let participant;
    try {
        participant = await getJobForParticipant(req.params.jobId, req.user.userId);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        return res.status(500).json({ error: 'Authorization failed.' });
    }
    // Contractors can upload anything in the allowlist; homeowners are photo-only.
    const isHomeownerUpload = participant.role === 'homeowner';

    let busboy;
    try {
        busboy = Busboy({ headers: req.headers, limits: { fileSize: MAX_DOC_BYTES, files: 1 } });
    } catch (err) {
        return res.status(400).json({ error: 'Invalid upload request.' });
    }

    let responded = false;
    const sendError = (status, message) => {
        if (responded) return;
        responded = true;
        res.status(status).json({ error: message });
    };

    let fileHandled = false;
    let category = isHomeownerUpload ? 'Photo' : 'Other';
    let originalName = null;

    busboy.on('field', (name, val) => {
        if (name === 'category' && DOC_CATEGORIES.includes(val)) {
            // Homeowner uploads stay categorized as Photo regardless of client input.
            if (!isHomeownerUpload) category = val;
        }
    });

    busboy.on('file', (fieldname, file, info) => {
        if (fieldname !== 'document') { file.resume(); return; }
        if (fileHandled) { file.resume(); return; }
        fileHandled = true;

        const mimetype = ((info && info.mimeType) || '').toLowerCase();
        originalName = (info && info.filename) || 'document';

        const allowed = isHomeownerUpload ? HOMEOWNER_ALLOWED_MIMES : ALLOWED_DOC_MIMES;
        if (!allowed.has(mimetype)) {
            file.resume();
            const msg = isHomeownerUpload
                ? 'Only photos are accepted (JPG, PNG, or HEIC).'
                : 'File type not supported. Use PDF or image (JPG, PNG, WEBP, HEIC, GIF).';
            return sendError(400, msg);
        }

        const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-60);
        const storagePath = `job-documents/${participant.jobId}/${Date.now()}-${Math.random().toString(36).slice(2)}-${safeName}`;
        const remoteFile = bucket.file(storagePath);
        const writeStream = remoteFile.createWriteStream({ metadata: { contentType: mimetype } });

        let oversize = false;
        let size = 0;
        file.on('limit', () => {
            oversize = true;
            writeStream.destroy();
            sendError(400, 'File is too large. Max 15MB.');
        });
        file.on('data', (chunk) => { size += chunk.length; });
        file.on('error', (err) => writeStream.destroy(err));

        writeStream.on('error', (err) => {
            if (oversize) return;
            console.error('Doc upload write error:', err);
            sendError(500, 'Failed to upload document.');
        });

        writeStream.on('finish', async () => {
            if (oversize || responded) return;
            try {
                let uploaderName;
                if (isHomeownerUpload) {
                    const userDoc = await db.collection('users').doc(req.user.userId).get();
                    uploaderName = userDoc.exists ? userDoc.data().name : 'Homeowner';
                } else {
                    uploaderName = (await getContractorName(req.user.userId)) || 'Contractor';
                }
                const docRef = await db.collection('job_documents').add({
                    job_id: participant.jobId,
                    lead_id: participant.job.lead_id || null,
                    uploader_id: req.user.userId,
                    uploader_role: participant.role,
                    uploader_name: uploaderName,
                    original_name: originalName,
                    mime: mimetype,
                    size,
                    storage_path: storagePath,
                    category,
                    createdAt: admin.firestore.FieldValue.serverTimestamp()
                });
                const [downloadUrl] = await remoteFile.getSignedUrl({
                    action: 'read',
                    expires: Date.now() + 60 * 60 * 1000
                });
                responded = true;
                res.status(201).json({
                    id: docRef.id,
                    job_id: participant.jobId,
                    uploader_id: req.user.userId,
                    uploader_name: uploaderName,
                    uploader_role: participant.role,
                    original_name: originalName,
                    category,
                    size,
                    mime: mimetype,
                    download_url: downloadUrl
                });
            } catch (err) {
                console.error('Doc finalize error:', err);
                sendError(500, 'Failed to finalize document.');
            }
        });

        file.pipe(writeStream);
    });

    busboy.on('error', (err) => {
        console.error('Busboy doc error:', err);
        sendError(500, 'Upload failed.');
    });

    busboy.on('finish', () => {
        if (!fileHandled) sendError(400, 'No document provided.');
    });

    req.pipe(busboy);
});

app.delete('/api/jobs/:jobId/documents/:docId', requireAuth, async (req, res) => {
    if (!bucket) return res.status(503).json({ error: 'Document storage is not configured yet.' });
    try {
        const { jobId } = await getJobForParticipant(req.params.jobId, req.user.userId);
        const docRef = db.collection('job_documents').doc(req.params.docId);
        const docDoc = await docRef.get();
        if (!docDoc.exists) return res.status(404).json({ error: 'Document not found.' });
        const docData = docDoc.data();
        if (docData.job_id !== jobId) return res.status(404).json({ error: 'Document not found.' });
        if (docData.uploader_id !== req.user.userId) {
            return res.status(403).json({ error: 'Only the uploader can delete this document.' });
        }
        const createdMs = docData.createdAt?.toMillis?.() || 0;
        if (createdMs && (Date.now() - createdMs > 24 * 60 * 60 * 1000)) {
            return res.status(403).json({ error: 'Document is older than 24 hours and can no longer be deleted.' });
        }
        try { await bucket.file(docData.storage_path).delete(); } catch { /* ignore */ }
        await docRef.delete();
        res.json({ message: 'Document deleted.' });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('docs delete error', err);
        res.status(500).json({ error: 'Failed to delete document.' });
    }
});

// ── SMART DOCUMENTS + LIVE BILL ──────────────────────────────────────────────
// Every upload gets classified by AI (Photo/Plan/Receipt/Permit/Other) via the
// process endpoint, called by the frontend right after /complete. Receipts get
// line items extracted in the same model call, stored in receipt_extractions
// (doc id = document id). The bill is computed live from those extractions.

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

// ── PROJECT DETAIL ───────────────────────────────────────────────────────────
// Returns a single project (job) with the names of both parties + the linked
// lead. Used by the project workspace page on both contractor and homeowner side.
// Resolve an opaque id from the URL to a job id. Accepts either a job id
// (the common path) or a lead id (defensive — handy if some link in the
// product references a lead instead of a project).
async function resolveProjectId(rawId) {
    const jobDoc = await db.collection('jobs').doc(rawId).get();
    if (jobDoc.exists) return rawId;
    const linkedJob = await db.collection('jobs').where('lead_id', '==', rawId).limit(1).get();
    if (!linkedJob.empty) return linkedJob.docs[0].id;
    return rawId; // let getJobForParticipant throw a clean 404
}

app.get('/api/projects/:projectId', requireAuth, async (req, res) => {
    try {
        const projectId = await resolveProjectId(req.params.projectId);
        const { job, role } = await getJobForParticipant(projectId, req.user.userId);
        const out = { id: projectId, role, ...job };

        // Pull lead for status, urgency, and contractor name display.
        if (job.lead_id) {
            const leadDoc = await db.collection('leads').doc(job.lead_id).get();
            if (leadDoc.exists) {
                const lead = leadDoc.data();
                out.lead = {
                    id: leadDoc.id,
                    name: lead.name,
                    email: lead.email,
                    phone: lead.phone,
                    service: lead.service,
                    job_title: lead.job_title,
                    description: lead.description,
                    urgency: lead.urgency,
                    zip_code: lead.zip_code,
                    status: lead.status,
                    contractor_name: lead.contractor_name
                };
            }
        }

        // Names for header display.
        if (job.contractor_user_id) {
            out.contractor_name = (await getContractorName(job.contractor_user_id)) || 'Contractor';
        }
        if (job.homeowner_user_id) {
            const userDoc = await db.collection('users').doc(job.homeowner_user_id).get();
            if (userDoc.exists) out.homeowner_name = userDoc.data().name || 'Homeowner';
        }

        res.json(out);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('project detail error:', err);
        res.status(500).json({ error: 'Failed to load project.' });
    }
});

// ── MILESTONES (project timeline) ────────────────────────────────────────────
// Contractor creates/edits an ordered list of milestones per project. Homeowner
// can read them. project_id maps to the existing jobs collection id.
const MILESTONE_STATUSES = ['upcoming', 'in_progress', 'completed'];

function parseMilestoneDate(raw) {
    if (!raw) return null;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return null;
    return admin.firestore.Timestamp.fromDate(d);
}

function sanitizeMilestoneText(value, maxLen) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxLen);
}

app.get('/api/projects/:projectId/milestones', requireAuth, async (req, res) => {
    try {
        await getJobForParticipant(req.params.projectId, req.user.userId);
        const snap = await db.collection('milestones')
            .where('project_id', '==', req.params.projectId)
            .get();
        const items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        items.sort((a, b) => {
            if ((a.sort_order || 0) !== (b.sort_order || 0)) {
                return (a.sort_order || 0) - (b.sort_order || 0);
            }
            const at = a.scheduled_date?.toMillis?.() || 0;
            const bt = b.scheduled_date?.toMillis?.() || 0;
            return at - bt;
        });
        res.json(items);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('milestones list error:', err);
        res.status(500).json({ error: 'Failed to load milestones.' });
    }
});

app.post('/api/projects/:projectId/milestones', requireAuth, async (req, res) => {
    try {
        const participant = await getJobForParticipant(req.params.projectId, req.user.userId);
        if (participant.role !== 'contractor') {
            return res.status(403).json({ error: 'Only the contractor can add milestones.' });
        }
        const title = sanitizeMilestoneText(req.body?.title, 120);
        if (!title) return res.status(400).json({ error: 'Title is required.' });

        const scheduled_date = parseMilestoneDate(req.body?.scheduled_date);
        if (req.body?.scheduled_date && !scheduled_date) {
            return res.status(400).json({ error: 'Scheduled date is invalid.' });
        }
        const status = MILESTONE_STATUSES.includes(req.body?.status) ? req.body.status : 'upcoming';
        const homeowner_note = sanitizeMilestoneText(req.body?.homeowner_note || '', 500) || null;

        // Default sort_order to end of list.
        const existing = await db.collection('milestones')
            .where('project_id', '==', req.params.projectId)
            .get();
        const nextOrder = existing.size;

        const ref = await db.collection('milestones').add({
            project_id: req.params.projectId,
            title,
            scheduled_date,
            homeowner_note,
            status,
            sort_order: typeof req.body?.sort_order === 'number' ? req.body.sort_order : nextOrder,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        res.status(201).json({ id: ref.id });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('milestone create error:', err);
        res.status(500).json({ error: 'Failed to add milestone.' });
    }
});

app.patch('/api/projects/:projectId/milestones/:milestoneId', requireAuth, async (req, res) => {
    try {
        const participant = await getJobForParticipant(req.params.projectId, req.user.userId);
        if (participant.role !== 'contractor') {
            return res.status(403).json({ error: 'Only the contractor can edit milestones.' });
        }
        const ref = db.collection('milestones').doc(req.params.milestoneId);
        const doc = await ref.get();
        if (!doc.exists || doc.data().project_id !== req.params.projectId) {
            return res.status(404).json({ error: 'Milestone not found.' });
        }
        const update = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
        if ('title' in req.body) {
            const t = sanitizeMilestoneText(req.body.title, 120);
            if (!t) return res.status(400).json({ error: 'Title cannot be empty.' });
            update.title = t;
        }
        if ('scheduled_date' in req.body) {
            if (req.body.scheduled_date === null || req.body.scheduled_date === '') {
                update.scheduled_date = null;
            } else {
                const parsed = parseMilestoneDate(req.body.scheduled_date);
                if (!parsed) return res.status(400).json({ error: 'Scheduled date is invalid.' });
                update.scheduled_date = parsed;
            }
        }
        if ('homeowner_note' in req.body) {
            update.homeowner_note = sanitizeMilestoneText(req.body.homeowner_note || '', 500) || null;
        }
        if ('status' in req.body) {
            if (!MILESTONE_STATUSES.includes(req.body.status)) {
                return res.status(400).json({ error: 'Invalid status.' });
            }
            update.status = req.body.status;
        }
        if ('sort_order' in req.body && typeof req.body.sort_order === 'number') {
            update.sort_order = req.body.sort_order;
        }
        await ref.update(update);
        res.json({ message: 'Milestone updated.' });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('milestone update error:', err);
        res.status(500).json({ error: 'Failed to update milestone.' });
    }
});

app.delete('/api/projects/:projectId/milestones/:milestoneId', requireAuth, async (req, res) => {
    try {
        const participant = await getJobForParticipant(req.params.projectId, req.user.userId);
        if (participant.role !== 'contractor') {
            return res.status(403).json({ error: 'Only the contractor can remove milestones.' });
        }
        const ref = db.collection('milestones').doc(req.params.milestoneId);
        const doc = await ref.get();
        if (!doc.exists || doc.data().project_id !== req.params.projectId) {
            return res.status(404).json({ error: 'Milestone not found.' });
        }
        await ref.delete();
        res.json({ message: 'Milestone removed.' });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('milestone delete error:', err);
        res.status(500).json({ error: 'Failed to remove milestone.' });
    }
});

// ── EMPLOYEES (contractor crew — never exposed to homeowners) ───────────────
function requireContractor(req, res) {
    if (req.user.role !== 'contractor') {
        res.status(403).json({ error: 'Forbidden' });
        return false;
    }
    return true;
}

app.get('/api/employees', requireAuth, async (req, res) => {
    if (!requireContractor(req, res)) return;
    try {
        const snap = await db.collection('employees')
            .where('contractor_id', '==', req.user.userId)
            .get();
        const items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        items.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        res.json(items);
    } catch (err) {
        console.error('employees list error:', err);
        res.status(500).json({ error: 'Failed to load crew.' });
    }
});

app.post('/api/employees', requireAuth, async (req, res) => {
    if (!requireContractor(req, res)) return;
    const name  = (req.body?.name  || '').trim().slice(0, 80);
    const role  = (req.body?.role  || '').trim().slice(0, 60);
    const phone = (req.body?.phone || '').trim().slice(0, 30);
    const email = (req.body?.email || '').trim().toLowerCase().slice(0, 120);
    const is_active = req.body?.is_active === false ? false : true;
    if (!name) return res.status(400).json({ error: 'Name is required.' });
    try {
        const ref = await db.collection('employees').add({
            contractor_id: req.user.userId,
            name, role: role || null, phone: phone || null, email: email || null,
            is_active,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
        res.status(201).json({ id: ref.id });
    } catch (err) {
        console.error('employee create error:', err);
        res.status(500).json({ error: 'Failed to add crew member.' });
    }
});

app.patch('/api/employees/:id', requireAuth, async (req, res) => {
    if (!requireContractor(req, res)) return;
    try {
        const ref = db.collection('employees').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists || doc.data().contractor_id !== req.user.userId) {
            return res.status(404).json({ error: 'Crew member not found.' });
        }
        const update = {};
        if ('name'  in req.body) {
            const n = (req.body.name || '').trim().slice(0, 80);
            if (!n) return res.status(400).json({ error: 'Name cannot be empty.' });
            update.name = n;
        }
        if ('role'  in req.body) update.role  = (req.body.role  || '').trim().slice(0, 60) || null;
        if ('phone' in req.body) update.phone = (req.body.phone || '').trim().slice(0, 30) || null;
        if ('email' in req.body) update.email = (req.body.email || '').trim().toLowerCase().slice(0, 120) || null;
        if ('is_active' in req.body) update.is_active = !!req.body.is_active;
        await ref.update(update);
        res.json({ message: 'Crew member updated.' });
    } catch (err) {
        console.error('employee update error:', err);
        res.status(500).json({ error: 'Failed to update crew member.' });
    }
});

app.delete('/api/employees/:id', requireAuth, async (req, res) => {
    if (!requireContractor(req, res)) return;
    try {
        const ref = db.collection('employees').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists || doc.data().contractor_id !== req.user.userId) {
            return res.status(404).json({ error: 'Crew member not found.' });
        }
        // Cascade: remove all assignments for this employee.
        const assignSnap = await db.collection('employee_assignments')
            .where('employee_id', '==', req.params.id)
            .get();
        const batch = db.batch();
        assignSnap.docs.forEach(d => batch.delete(d.ref));
        batch.delete(ref);
        await batch.commit();
        res.json({ message: 'Crew member removed.' });
    } catch (err) {
        console.error('employee delete error:', err);
        res.status(500).json({ error: 'Failed to remove crew member.' });
    }
});

// ── EMPLOYEE ASSIGNMENTS ─────────────────────────────────────────────────────
async function getEmployeeForContractor(employeeId, contractorUserId) {
    const doc = await db.collection('employees').doc(employeeId).get();
    if (!doc.exists) throw { status: 404, message: 'Crew member not found.' };
    if (doc.data().contractor_id !== contractorUserId) {
        throw { status: 403, message: 'Not authorized.' };
    }
    return { id: doc.id, ...doc.data() };
}

// List assignments for the contractor. Optional filters: ?date=YYYY-MM-DD,
// ?employee_id=, ?project_id=. Empty query returns the next 14 days.
app.get('/api/employee-assignments', requireAuth, async (req, res) => {
    if (!requireContractor(req, res)) return;
    try {
        // Collect employee IDs that belong to this contractor.
        const empSnap = await db.collection('employees')
            .where('contractor_id', '==', req.user.userId)
            .get();
        const myEmployees = new Map(empSnap.docs.map(d => [d.id, d.data()]));
        if (myEmployees.size === 0) return res.json([]);

        let snap;
        if (req.query.employee_id) {
            if (!myEmployees.has(req.query.employee_id)) return res.json([]);
            snap = await db.collection('employee_assignments')
                .where('employee_id', '==', req.query.employee_id).get();
        } else if (req.query.project_id) {
            // Ensure caller owns the project.
            try { await getJobForParticipant(req.query.project_id, req.user.userId); }
            catch (err) {
                if (err.status === 403) return res.status(403).json({ error: 'Not authorized for this project.' });
                throw err;
            }
            snap = await db.collection('employee_assignments')
                .where('project_id', '==', req.query.project_id).get();
        } else if (req.query.date) {
            snap = await db.collection('employee_assignments')
                .where('assigned_date', '==', req.query.date).get();
        } else {
            snap = await db.collection('employee_assignments').get();
        }
        const rows = snap.docs
            .map(d => ({ id: d.id, ...d.data() }))
            .filter(a => myEmployees.has(a.employee_id))
            .map(a => ({
                ...a,
                employee_name: myEmployees.get(a.employee_id).name,
                employee_role: myEmployees.get(a.employee_id).role || null
            }));
        rows.sort((a, b) => {
            if (a.assigned_date !== b.assigned_date) return (a.assigned_date || '').localeCompare(b.assigned_date || '');
            return (a.shift_start || '').localeCompare(b.shift_start || '');
        });
        res.json(rows);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('assignments list error:', err);
        res.status(500).json({ error: 'Failed to load schedule.' });
    }
});

app.post('/api/employee-assignments', requireAuth, async (req, res) => {
    if (!requireContractor(req, res)) return;
    const { employee_id, project_id, milestone_id, assigned_date, shift_start, shift_end, notes, force } = req.body || {};
    if (!employee_id || !project_id || !assigned_date) {
        return res.status(400).json({ error: 'employee_id, project_id, and assigned_date are required.' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(assigned_date)) {
        return res.status(400).json({ error: 'assigned_date must be YYYY-MM-DD.' });
    }
    try {
        await getEmployeeForContractor(employee_id, req.user.userId);
        const participant = await getJobForParticipant(project_id, req.user.userId);
        if (participant.role !== 'contractor') {
            return res.status(403).json({ error: 'Not authorized for this project.' });
        }
        if (milestone_id) {
            const mDoc = await db.collection('milestones').doc(milestone_id).get();
            if (!mDoc.exists || mDoc.data().project_id !== project_id) {
                return res.status(400).json({ error: 'Milestone does not belong to this project.' });
            }
        }
        // Double-booking check.
        const dbSnap = await db.collection('employee_assignments')
            .where('employee_id', '==', employee_id)
            .where('assigned_date', '==', assigned_date)
            .get();
        if (!dbSnap.empty && !force) {
            const existing = dbSnap.docs.map(d => ({ id: d.id, ...d.data() }));
            return res.status(409).json({
                error: 'DOUBLE_BOOKED',
                message: 'This crew member is already booked for that day.',
                existing
            });
        }
        const ref = await db.collection('employee_assignments').add({
            employee_id,
            project_id,
            milestone_id: milestone_id || null,
            assigned_date,
            shift_start: shift_start || null,
            shift_end: shift_end || null,
            notes: notes ? String(notes).slice(0, 300) : null,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
        res.status(201).json({ id: ref.id });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('assignment create error:', err);
        res.status(500).json({ error: 'Failed to assign crew.' });
    }
});

app.delete('/api/employee-assignments/:id', requireAuth, async (req, res) => {
    if (!requireContractor(req, res)) return;
    try {
        const ref = db.collection('employee_assignments').doc(req.params.id);
        const doc = await ref.get();
        if (!doc.exists) return res.status(404).json({ error: 'Assignment not found.' });
        // Verify ownership via the employee record.
        const empDoc = await db.collection('employees').doc(doc.data().employee_id).get();
        if (!empDoc.exists || empDoc.data().contractor_id !== req.user.userId) {
            return res.status(403).json({ error: 'Not authorized.' });
        }
        await ref.delete();
        res.json({ message: 'Assignment removed.' });
    } catch (err) {
        console.error('assignment delete error:', err);
        res.status(500).json({ error: 'Failed to remove assignment.' });
    }
});

// ── FRONTEND ROUTES ──────────────────────────────────────────────────────────
app.get('/', (_req, res) => {
    res.sendFile(path.join(frontendRoot, 'index.html'));
});

app.get('/:page', (req, res, next) => {
    const pagePath = path.join(frontendRoot, `${req.params.page}.html`);
    if (!fs.existsSync(pagePath)) return next();
    res.sendFile(pagePath);
});

// Final 404 — Express 5: plain middleware, no '*' route string.
app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'Not found.' });
    }
    res.status(404).sendFile(path.join(frontendRoot, '404.html'));
});

// ── START ─────────────────────────────────────────────────────────────────────
if (process.env.NODE_ENV !== 'production') {
    app.listen(port, () => console.log(`🚀 Server running on port ${port}`));
}
module.exports = app;

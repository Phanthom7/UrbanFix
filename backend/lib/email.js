// Email delivery — currently a console-log stub.
//
// Swap to Resend later by:
//   1. npm i resend
//   2. set RESEND_API_KEY env var (via Vercel Marketplace integration)
//   3. uncomment the Resend block below
//
// The function signature is kept stable so call sites don't change.

// const { Resend } = require('resend');
// const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

const FROM_ADDRESS = process.env.EMAIL_FROM || 'UrbanFix <onboarding@resend.dev>';

async function sendEmail({ to, subject, text, html }) {
    if (!to) return { ok: false, reason: 'no_recipient' };

    // ── Resend path (commented; flip on when you've set RESEND_API_KEY) ──
    // if (resend) {
    //     try {
    //         const { data, error } = await resend.emails.send({
    //             from: FROM_ADDRESS,
    //             to: [to],
    //             subject,
    //             text,
    //             html
    //         });
    //         if (error) {
    //             console.error('Resend error:', error);
    //             return { ok: false, reason: 'resend_error', error };
    //         }
    //         return { ok: true, id: data?.id };
    //     } catch (err) {
    //         console.error('Resend send threw:', err);
    //         return { ok: false, reason: 'exception', error: err.message };
    //     }
    // }

    // ── Stub path: log and move on. Caller can also surface the link in API response. ──
    console.log('───── EMAIL (stub, no provider) ─────');
    console.log('To:      ', to);
    console.log('From:    ', FROM_ADDRESS);
    console.log('Subject: ', subject);
    if (text) console.log('Text:\n' + text);
    console.log('─────────────────────────────────────');
    return { ok: true, stubbed: true };
}

function buildMagicLinkUrl(token) {
    const base = process.env.FRONTEND_URL || 'http://localhost:3000';
    return `${base.replace(/\/$/, '')}/project.html?token=${encodeURIComponent(token)}`;
}

async function sendMagicLink({ to, homeownerName, contractorName, projectTitle, magicLinkUrl }) {
    const greeting = homeownerName ? `Hi ${homeownerName.split(' ')[0]},` : 'Hi,';
    const contractor = contractorName || 'Your contractor';
    const project = projectTitle || 'your project';
    const subject = `${contractor} accepted your request — open your project space`;
    const text =
`${greeting}

${contractor} has accepted your request for ${project}.

Open your shared project space here — no password needed:
${magicLinkUrl}

You can message your contractor, see your project timeline, and share photos here.

— UrbanFix`;
    return sendEmail({ to, subject, text });
}

module.exports = { sendEmail, sendMagicLink, buildMagicLinkUrl };

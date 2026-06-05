// Email delivery via Resend, with a console-log fallback when RESEND_API_KEY isn't set.
//
// Env vars:
//   RESEND_API_KEY  — auto-provisioned by the Vercel Marketplace Resend integration
//   EMAIL_FROM      — e.g. 'UrbanFix <noreply@urbanfixsc.com>' (domain must be verified in Resend)
//   FRONTEND_URL    — base URL used to build links inside emails

const { Resend } = require('resend');
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

const FROM_ADDRESS = process.env.EMAIL_FROM || 'UrbanFix <noreply@urbanfixsc.com>';

async function sendEmail({ to, subject, text, html, idempotencyKey }) {
    if (!to) return { ok: false, reason: 'no_recipient' };

    if (resend) {
        try {
            const payload = {
                from: FROM_ADDRESS,
                to: [to],
                subject,
                text,
                html
            };
            if (idempotencyKey) payload.idempotencyKey = idempotencyKey;
            const { data, error } = await resend.emails.send(payload);
            if (error) {
                console.error('Resend error:', error);
                return { ok: false, reason: 'resend_error', error };
            }
            return { ok: true, id: data?.id };
        } catch (err) {
            console.error('Resend send threw:', err);
            return { ok: false, reason: 'exception', error: err.message };
        }
    }

    // Fallback: log and move on. Useful for local dev without a key.
    console.log('───── EMAIL (stub, no RESEND_API_KEY) ─────');
    console.log('To:      ', to);
    console.log('From:    ', FROM_ADDRESS);
    console.log('Subject: ', subject);
    if (text) console.log('Text:\n' + text);
    console.log('───────────────────────────────────────────');
    return { ok: true, stubbed: true };
}

function buildMagicLinkUrl(token) {
    const base = process.env.FRONTEND_URL || 'http://localhost:3000';
    return `${base.replace(/\/$/, '')}/project.html?token=${encodeURIComponent(token)}`;
}

function buildPasswordResetUrl(token) {
    const base = process.env.FRONTEND_URL || 'http://localhost:3000';
    return `${base.replace(/\/$/, '')}/reset-password.html?token=${encodeURIComponent(token)}`;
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

async function sendPasswordReset({ to, name, resetUrl, token }) {
    const greeting = name ? `Hi ${name.split(' ')[0]},` : 'Hi,';
    const subject = 'Reset your UrbanFix password';
    const text =
`${greeting}

We got a request to reset your UrbanFix password. Click the link below to choose a new one:

${resetUrl}

This link expires in 1 hour. If you didn't ask for this, you can ignore this email — your password won't change.

— UrbanFix`;
    const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #141210;">
  <h2 style="font-family: Georgia, serif; font-weight: 600; font-size: 24px; margin: 0 0 16px;">Reset your password</h2>
  <p style="font-size: 16px; line-height: 1.5; margin: 0 0 16px;">${greeting}</p>
  <p style="font-size: 16px; line-height: 1.5; margin: 0 0 24px;">We got a request to reset your UrbanFix password. Click the button below to choose a new one.</p>
  <p style="margin: 0 0 24px;">
    <a href="${resetUrl}" style="display: inline-block; background: #C85A2A; color: #F5F0E8; text-decoration: none; padding: 14px 24px; border-radius: 8px; font-weight: 500;">Reset password</a>
  </p>
  <p style="font-size: 14px; line-height: 1.5; color: #6C665D; margin: 0 0 8px;">Or paste this link into your browser:</p>
  <p style="font-size: 14px; line-height: 1.5; word-break: break-all; margin: 0 0 24px;"><a href="${resetUrl}" style="color: #C85A2A;">${resetUrl}</a></p>
  <p style="font-size: 14px; line-height: 1.5; color: #6C665D; margin: 0;">This link expires in 1 hour. If you didn't ask for this, you can ignore this email — your password won't change.</p>
  <p style="font-size: 14px; line-height: 1.5; color: #6C665D; margin: 24px 0 0;">— UrbanFix</p>
</div>`;
    const idempotencyKey = token ? `password-reset/${token}` : undefined;
    return sendEmail({ to, subject, text, html, idempotencyKey });
}

module.exports = { sendEmail, sendMagicLink, sendPasswordReset, buildMagicLinkUrl, buildPasswordResetUrl };

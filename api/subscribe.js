// api/subscribe.js
// Per-IP rate limit: 10 signups per IP per hour (list-abuse protection)
const signupHits = new Map();
function checkRateLimit(ip) {
  const now = Date.now();
  const WINDOW_MS = 60 * 60 * 1000;
  const MAX_HITS = 10;
  const hits = (signupHits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (hits.length >= MAX_HITS) return false;
  hits.push(now);
  signupHits.set(ip, hits);
  return true;
}

async function handler(req, res) {
  // CORS (spec 2 hardening): only the site's own origins may post from a
  // browser. Reflect an allowlisted Origin; anything else gets no header.
  const ALLOWED_ORIGINS = ['https://themeparkcopilot.com', 'https://www.themeparkcopilot.com'];
  const reqOrigin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(reqOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method === 'GET') return res.status(200).json({ ok: true });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (reqOrigin && !ALLOWED_ORIGINS.includes(reqOrigin)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  // Rate-limit key (spec 2 hardening): x-vercel-forwarded-for is set by
  // Vercel's edge and cannot be spoofed by the client; the raw
  // x-forwarded-for first hop can, so it is no longer used.
  const ip = req.headers['x-vercel-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
  if (!checkRateLimit(ip)) {
    return res.status(429).json({ error: 'Too many signups from this address. Please try again later.' });
  }

  const { email } = req.body || {};
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Valid email required' });
  }

  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_API_KEY) return res.status(500).json({ error: 'Email service not configured' });

  try {
    // Add to audience
    const audienceId = await getOrCreateAudience(RESEND_API_KEY);
    const contactRes = await fetch(
      `https://api.resend.com/audiences/${audienceId}/contacts`,
      {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim().toLowerCase(), unsubscribed: false }),
      }
    );
    const contactData = await contactRes.json();
    if (!contactRes.ok) {
      const msg = JSON.stringify(contactData);
      if (msg.includes('already exists') || msg.includes('duplicate')) {
        return res.status(200).json({ success: true });
      }
      // Spec 2 hardening: Resend's error payload can echo the submitted
      // email — log only the status and error name, and return a generic
      // error to the browser (no provider details).
      console.error('Resend contact error:', contactRes.status, (contactData && contactData.name) || 'unknown');
      return res.status(500).json({ error: 'Could not save email' });
    }

    // Welcome email DISABLED (Beau's ruling, 2027-01-01): the template body
    // copy is Beau-approved (2027-01-01), but the template still has no working
    // unsubscribe link and no postal address. Do not re-enable until both are
    // added (Claude msg 313 safeguard); re-enable by setting
    // WELCOME_EMAIL_ENABLED=1 in the Vercel project environment.
    // Signup/contact creation is unaffected.
    if (process.env.WELCOME_EMAIL_ENABLED === '1') try {
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: 'Theme Park Co-Pilot <hello@themeparkcopilot.com>',
          to: email.trim().toLowerCase(),
          subject: "You\u2019re on the list \u2014 Theme Park Co-Pilot",
          html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#071E25;color:#fff;border-radius:12px;">
            <div style="font-size:26px;font-weight:900;color:#fff;margin-bottom:10px;">Smarter days.<br><span style="color:#F5A623;">More magic.</span></div>
            <p style="font-size:14px;color:rgba(255,255,255,0.55);line-height:1.65;">Thanks for joining the Theme Park Co-Pilot launch list. We'll email you when the app launches. You can unsubscribe at any time.</p>
            <p style="font-size:11px;color:rgba(255,255,255,0.25);">Questions? <a href="mailto:hello@themeparkcopilot.com" style="color:rgba(255,255,255,0.4);">hello@themeparkcopilot.com</a></p>
          </div>`,
        }),
      });
    } catch (emailErr) {
      console.warn('Welcome email failed (non-fatal):', emailErr.message);
    }

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('Subscribe error:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
}

async function getOrCreateAudience(apiKey) {
  const AUDIENCE_NAME = 'Theme Park Co-Pilot Early Access';
  const listRes = await fetch('https://api.resend.com/audiences', {
    headers: { 'Authorization': `Bearer ${apiKey}` },
  });
  const listData = await listRes.json();
  if (listData.data && listData.data.length > 0) {
    const existing = listData.data.find(a => a.name === AUDIENCE_NAME);
    if (existing) return existing.id;
  }
  const createRes = await fetch('https://api.resend.com/audiences', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: AUDIENCE_NAME }),
  });
  const created = await createRes.json();
  if (!createRes.ok) throw new Error('Could not create audience: ' + JSON.stringify(created));
  return created.id;
}

handler.config = { maxDuration: 10 };
export default handler;

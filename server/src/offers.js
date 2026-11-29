// "Didn't finish booking" follow-up.
// Someone fills in the booking form and goes to Stripe, but doesn't pay. If the
// hire was worth at least recovery.minAmount, a couple of hours later they get
// ONE email with a personal discount link, and the owner gets an email with
// their phone number. The link is signed (it can't be made up or edited) and
// works once, until it expires.
import crypto from 'node:crypto';
import { query } from './db.js';
import { sendEmail, escapeHtml as h } from './email.js';
import { recovery, business } from './config.js';
import { todayLocal } from './pricing.js';

const baseUrl = () => (process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const money = (c) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
const shortDate = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-AU', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });
const when = (d) => d.toLocaleString('en-AU', { timeZone: 'Australia/Brisbane', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function secret() { return process.env.SESSION_SECRET || 'local-dev'; }
function sign(bookingId, exp) {
  return crypto.createHmac('sha256', secret()).update(`offer:${bookingId}.${exp}`).digest('base64url').slice(0, 24);
}

/** A signed offer token for an abandoned booking, valid until `expires` (Date). */
export function offerToken(bookingId, expires) {
  const exp = Math.floor(expires.getTime() / 1000);
  return `${bookingId}.${exp}.${sign(bookingId, exp)}`;
}

/** Reads a token: { bookingId, expires } if the signature is right and it hasn't expired, else null. */
export function readOfferToken(token, now = new Date()) {
  if (typeof token !== 'string' || token.length > 120) return null;
  const [bookingId, expStr, sig] = token.split('.');
  if (!UUID.test(bookingId || '') || !/^\d{9,11}$/.test(expStr || '') || typeof sig !== 'string') return null;
  const good = sign(bookingId, Number(expStr));
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  const expires = new Date(Number(expStr) * 1000);
  if (expires <= now) return null;
  return { bookingId, expires };
}

/**
 * Checks an offer link is still usable: valid, not expired, and not already used for a paid booking.
 * Returns { percentOff, fromBookingId, expires } or null.
 */
export async function checkOffer(token, now = new Date()) {
  const t = readOfferToken(token, now);
  if (!t) return null;
  const [row] = await query(
    `select b.id from bookings b
      where b.id = $1 and b.paid_at is null
        and not exists (select 1 from bookings o where o.offer_from = b.id::text and o.paid_at is not null)`,
    [t.bookingId]);
  if (!row) return null;
  return { percentOff: recovery.percentOff, fromBookingId: t.bookingId, expires: t.expires };
}

// ── Emails ───────────────────────────────────────────────────────────────────
function wrap(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#faf6f1;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#2c1810">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#faf6f1"><tr><td align="center" style="padding:16px 8px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e8ddd4">
<tr><td style="background:#8b2a3a;background-image:linear-gradient(135deg,#3d1832 0%,#8b2a3a 40%,#c44a2f 65%,#e8853a 85%,#f5c45a 100%);padding:22px 20px;color:#ffffff">
<div style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;opacity:.85">${h(business.name)}</div>
<div style="font-size:22px;font-weight:700;margin-top:4px">${h(title)}</div></td></tr>
<tr><td style="padding:20px;font-size:15px;line-height:1.5">${body}</td></tr>
<tr><td style="padding:14px 20px;border-top:1px solid #e8ddd4;font-size:12px;color:#8f7566">${h(business.name)} · Airlie Beach QLD · <a href="tel:${business.phone.replace(/\s/g, '')}" style="color:#8f7566">${h(business.phone)}</a></td></tr>
</table></td></tr></table></body></html>`;
}

export function offerLink(b, token) {
  const qs = new URLSearchParams({ start: b.start_date, end: b.end_date, count: String(b.scooter_count), offer: token });
  if (b.delivery) qs.set('delivery', '1');
  if (b.collection) qs.set('collection', '1');
  return `${baseUrl()}/book?${qs}`;
}

export function customerOffer(b, token, expires) {
  const first = b.customer_name.split(' ')[0];
  const before = b.rent_amount + b.delivery_amount;
  const off = Math.round((b.rent_amount * recovery.percentOff) / 100);
  const after = before - off;
  const what = `${b.scooter_count} scooter${b.scooter_count === 1 ? '' : 's'}, ${shortDate(b.start_date)} – ${shortDate(b.end_date)} (${b.days} day${b.days === 1 ? '' : 's'})`;
  const link = offerLink(b, token);
  const html = wrap(`${recovery.percentOff}% off your scooter hire`, `
<p style="margin:0 0 12px">Hi ${h(first)}, you started booking ${h(what)} but didn't get to the end.</p>
<p style="margin:0 0 12px">If you'd still like them, here's <b>${recovery.percentOff}% off</b> the hire, just for you:</p>
<div style="background:#faf6f1;border:1px solid #e8ddd4;border-radius:10px;padding:12px 14px;margin:12px 0;font-size:16px">
<span style="text-decoration:line-through;color:#8f7566">${money(before)}</span> &nbsp;<b style="font-size:22px">${money(after)}</b> &nbsp;<span style="color:#2f8a3e;font-weight:600">you save ${money(off)}</span></div>
<p style="margin:16px 0"><a href="${h(link)}" style="display:inline-block;background:#2f8a3e;color:#ffffff;text-decoration:none;font-weight:600;padding:13px 22px;border-radius:10px">Finish my booking: ${recovery.percentOff}% off</a></p>
<p style="margin:0 0 12px;font-size:14px;color:#6b4e42">The offer ends ${h(when(expires))}. Scooters are first come, first served, so we can't hold them until you book.</p>
<p style="margin:0 0 12px">Questions? Call or text ${h(business.phone)}, or just reply to this email.</p>
<p style="margin:0;font-size:12px;color:#8f7566">You're getting this because you started a booking on our website. Not interested? No worries, we won't email you about it again.</p>`);
  const text = [
    `Hi ${first}, you started booking ${what} with ${business.name} but didn't get to the end.`,
    `If you'd still like them, here's ${recovery.percentOff}% off the hire: ${money(before)} → ${money(after)} (you save ${money(off)}).`,
    `Finish your booking: ${link}`,
    `The offer ends ${when(expires)}.`,
    `Questions? Call or text ${business.phone}.`,
    `Not interested? We won't email you about it again.`,
  ].join('\n\n');
  return {
    to: b.customer_email,
    subject: `${recovery.percentOff}% off your scooters, ${shortDate(b.start_date)} – ${shortDate(b.end_date)} | ${business.name}`,
    html, text,
    replyTo: process.env.OWNER_NOTIFY_EMAIL || undefined,
    idempotencyKey: `offer-customer-${b.id}`,
  };
}

export function ownerOfferAlert(b, expires) {
  const before = b.rent_amount + b.delivery_amount;
  const tel = b.customer_phone.replace(/\s/g, '');
  const html = wrap("Didn't finish booking", `
<p style="margin:0 0 12px"><b>${h(b.customer_name)}</b> filled in the booking form and went to payment, but didn't pay.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="font-size:15px">
<tr><td style="padding:3px 12px 3px 0;color:#6b4e42">Hire</td><td>${b.scooter_count} scooter${b.scooter_count === 1 ? '' : 's'} · ${h(shortDate(b.start_date))} → ${h(shortDate(b.end_date))} · ${b.days} days</td></tr>
<tr><td style="padding:3px 12px 3px 0;color:#6b4e42">Price</td><td><b>${money(before)}</b></td></tr>
<tr><td style="padding:3px 12px 3px 0;color:#6b4e42">Phone</td><td><a href="tel:${h(tel)}" style="color:#c0392b">${h(b.customer_phone)}</a></td></tr>
<tr><td style="padding:3px 12px 3px 0;color:#6b4e42">Email</td><td><a href="mailto:${h(b.customer_email)}" style="color:#c0392b">${h(b.customer_email)}</a></td></tr>
</table>
<p style="margin:14px 0 0">We've emailed them ${recovery.percentOff}% off, which works until ${h(when(expires))}. A quick call or text could close it.</p>`);
  return {
    to: process.env.OWNER_NOTIFY_EMAIL || '(OWNER_NOTIFY_EMAIL not set)',
    subject: `Didn't finish booking: ${b.customer_name} – ${money(before)} – ${shortDate(b.start_date)}–${shortDate(b.end_date)}`,
    html,
    text: `${b.customer_name} went to payment but didn't pay: ${money(before)}, ${b.start_date} to ${b.end_date}. Phone ${b.customer_phone}, email ${b.customer_email}. We've emailed them ${recovery.percentOff}% off until ${when(expires)}.`,
    replyTo: b.customer_email,
    idempotencyKey: `offer-owner-${b.id}`,
  };
}

// ── The sweep ────────────────────────────────────────────────────────────────
/** Sends the follow-up for abandoned bookings that are due. Returns how many were sent. */
export async function sendRecoveryOffers(now = new Date()) {
  const dueBefore = new Date(now.getTime() - recovery.sendAfterMinutes * 60000);
  const tooOld = new Date(now.getTime() - 48 * 3600000);
  const rows = await query(
    `select b.id from bookings b
      where b.paid_at is null and b.recovery_sent_at is null and b.offer_from is null
        and (b.status = 'cancelled' or (b.status = 'pending_payment' and b.pending_expires_at < $1))
        and b.rent_amount + b.delivery_amount >= $2
        and b.created_at < $3 and b.created_at > $4
        and b.start_date >= $5
        -- they booked (and paid) anyway
        and not exists (select 1 from bookings o where o.customer_email = b.customer_email
                          and o.paid_at is not null and o.created_at > b.created_at - interval '1 day')
        -- only their latest attempt, and only once they've stopped trying
        and not exists (select 1 from bookings o where o.customer_email = b.customer_email
                          and o.created_at > b.created_at and o.paid_at is null)
        -- one offer per person per month
        and not exists (select 1 from bookings o where o.customer_email = b.customer_email
                          and o.recovery_sent_at > $1::timestamptz - interval '30 days')
      order by b.created_at limit 10`,
    [now, recovery.minAmount, dueBefore, tooOld, todayLocal(now)]);
  let sent = 0;
  for (const { id } of rows) {
    const [b] = await query(
      `update bookings set recovery_sent_at = $2 where id = $1 and recovery_sent_at is null returning *`, [id, now]);
    if (!b) continue;
    const expires = new Date(now.getTime() + recovery.validHours * 3600000);
    try {
      await sendEmail(customerOffer(b, offerToken(b.id, expires), expires));
      sent++;
      console.log(`[offer] ${recovery.percentOff}% follow-up sent for abandoned booking ${b.id}`);
    } catch (err) {
      console.error(`[offer] follow-up for ${b.id} failed: ${err.message}`);
      await query('update bookings set recovery_sent_at = null where id = $1', [b.id]).catch(() => {});
      continue;
    }
    if (process.env.OWNER_NOTIFY_EMAIL || !process.env.RESEND_API_KEY) {
      await sendEmail(ownerOfferAlert(b, expires)).catch((err) => console.error(`[offer] owner alert for ${b.id} failed: ${err.message}`));
    }
  }
  return sent;
}

export function startRecoverySweep(everyMs = 5 * 60 * 1000) {
  const t = setInterval(() => sendRecoveryOffers().catch((e) => console.error('[offer] sweep:', e.message)), everyMs);
  t.unref();
  return t;
}

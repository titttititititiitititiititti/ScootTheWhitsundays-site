import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ONLINE_PAYMENT = 'on'; // these tests cover the online-payment flow
process.env.LOCAL_DB_DIR = ':memory:';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-offer-'));
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.OWNER_NOTIFY_EMAIL = 'owner@example.com';
process.env.PUBLIC_BASE_URL = 'https://www.example.com';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL; else delete process.env.DATABASE_URL;
delete process.env.STRIPE_SECRET_KEY;
delete process.env.RESEND_API_KEY;
const { migrate, query } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { todayLocal } = await import('../src/pricing.js');
const { loadSettings } = await import('../src/settings.js');
const { setEmailSinkForTests } = await import('../src/email.js');
const { buildAgreement, allItemIds } = await import('../src/agreement.js');
const { quote } = await import('../src/pricing.js');
const { offerToken, readOfferToken, checkOffer, sendRecoveryOffers } = await import('../src/offers.js');

const sent = [];
setEmailSinkForTests(async (m) => { sent.push(m); });
await migrate();
await loadSettings();
await query(`insert into bikes (number, name) values (1,'A'),(2,'B'),(3,'C')`);
const server = createApp().listen(0);
const base = `http://localhost:${server.address().port}`;
test.after(() => server.close());

const addDays = (iso, k) => new Date(Date.parse(iso + 'T00:00:00Z') + k * 86400000).toISOString().slice(0, 10);
const PHOTO = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]).toString('base64');
const later = (h) => new Date(Date.now() + h * 3600000);

async function book({ startIn, days, bikeIds, email = 'jo@example.com', offer }) {
  const start = addDays(todayLocal(), startIn);
  const end = addDays(start, days - 1);
  const q = quote(start, end, bikeIds.length, new Date(), { percentOff: offer ? 15 : 0 });
  const res = await fetch(base + '/api/bookings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      start, end, bikeIds, name: 'Jo Rider', dob: '1995-04-02', phone: '0400 000 000', email,
      licNumber: 'ABC123', licType: 'Full car licence', lic12m: 'Yes', accidents: 'No', restrictions: 'No',
      accepted: allItemIds(buildAgreement(q)), signatureName: 'Jo Rider', signatureDate: todayLocal(),
      licencePhotos: bikeIds.map(() => PHOTO), offer,
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 201, JSON.stringify(data));
  return (await query('select * from bookings where id = $1', [data.bookingId]))[0];
}
const abandon = (id) => query(`update bookings set status = 'cancelled' where id = $1`, [id]);

test('offer links are signed and expire', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const tok = offerToken(id, later(48));
  assert.equal(readOfferToken(tok).bookingId, id);
  assert.equal(readOfferToken(tok.slice(0, -2) + 'xx'), null, 'edited signature');
  assert.equal(readOfferToken(tok.replace('.', '0.')), null, 'edited booking');
  assert.equal(readOfferToken(tok, later(49)), null, 'expired');
  assert.equal(readOfferToken('nonsense'), null);
});

test('abandoned $200+ booking: one email with 15% off after 2 hours, owner told; small ones skipped', async () => {
  const big = await book({ startIn: 10, days: 4, bikeIds: [1] });   // 4 × $60 = $240
  const small = await book({ startIn: 10, days: 2, bikeIds: [2], email: 'sam@example.com' }); // $120
  await abandon(big.id); await abandon(small.id);
  sent.length = 0;
  assert.equal(await sendRecoveryOffers(new Date()), 0, 'not straight away');
  assert.equal(await sendRecoveryOffers(later(2.5)), 1);
  assert.equal(await sendRecoveryOffers(later(3)), 0, 'only once');
  const [customer, owner] = sent;
  assert.equal(customer.to, 'jo@example.com');
  assert.match(customer.subject, /15% off your scooters/);
  assert.match(customer.html, /\$240<\/span> &nbsp;<b style="font-size:22px">\$204<\/b>/);
  assert.match(customer.html, /https:\/\/www\.example\.com\/book\?start=/);
  assert.equal(owner.to, 'owner@example.com');
  assert.match(owner.subject, /Didn't finish booking: Jo Rider – \$240/);
  assert.match(owner.html, /tel:0400000000/);
});

test('the link gives 15% off the rent, works once, and the booking records it', async () => {
  const [orig] = await query(`select * from bookings where customer_email = 'jo@example.com' and recovery_sent_at is not null`);
  const tok = offerToken(orig.id, later(48));
  const qs = `start=${orig.start_date}&end=${orig.end_date}&count=1&offer=${encodeURIComponent(tok)}`;
  const a = await fetch(`${base}/api/availability?${qs}`).then((r) => r.json());
  assert.equal(a.offer.percentOff, 15);
  assert.deepEqual([a.quote.rentFull, a.quote.discount, a.quote.rent], [24000, 3600, 20400]);
  const agr = await fetch(`${base}/api/agreement?${qs}`).then((r) => r.json());
  assert.match(JSON.stringify(agr.sections), /rental fee of \$204/);

  const b = await book({ startIn: 10, days: 4, bikeIds: [3], offer: tok });
  assert.equal(b.rent_amount, 20400);
  assert.equal(b.discount_amount, 3600);
  assert.equal(b.offer_from, orig.id);
  assert.ok(await checkOffer(tok), 'still usable until that booking is paid');
  await query(`update bookings set status = 'confirmed', paid_at = now() where id = $1`, [b.id]);
  assert.equal(await checkOffer(tok), null, 'used up once paid');
  const again = await fetch(`${base}/api/availability?${qs}`).then((r) => r.json());
  assert.equal(again.offer, null);
  assert.equal(again.offerInvalid, true);
  assert.equal(again.quote.rent, 24000);
});

test('a made-up offer is ignored when booking', async () => {
  const b = await book({ startIn: 20, days: 4, bikeIds: [1], email: 'x@example.com', offer: 'abc.123.def' });
  assert.equal(b.rent_amount, 24000);
  assert.equal(b.discount_amount, 0);
});

test('no follow-up if they went on to book and pay anyway', async () => {
  const first = await book({ startIn: 30, days: 5, bikeIds: [2], email: 'kim@example.com' });
  await abandon(first.id);
  const second = await book({ startIn: 30, days: 5, bikeIds: [2], email: 'kim@example.com' });
  await query(`update bookings set status = 'confirmed', paid_at = now() where id = $1`, [second.id]);
  sent.length = 0;
  await sendRecoveryOffers(later(3));
  assert.ok(!sent.some((m) => m.to === 'kim@example.com'));
});

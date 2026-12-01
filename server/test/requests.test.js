import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ONLINE_PAYMENT = 'off'; // booking requests: no payment, owner calls them
process.env.LOCAL_DB_DIR = ':memory:';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-req-'));
process.env.ADMIN_PIN = '1357';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.OWNER_NOTIFY_EMAIL = 'owner@example.com';
process.env.STRIPE_SECRET_KEY = 'sk_test_should_not_be_used';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL; else delete process.env.DATABASE_URL;
delete process.env.RESEND_API_KEY;
const { migrate, query } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { todayLocal, quote } = await import('../src/pricing.js');
const { loadSettings } = await import('../src/settings.js');
const { setEmailSinkForTests } = await import('../src/email.js');
const { buildAgreement, allItemIds } = await import('../src/agreement.js');
const { retryUnsentConfirmations } = await import('../src/notify.js');
const payments = await import('../src/payments.js');

const stripeCalls = [];
payments.setStripeForTests({ checkout: { sessions: { create: async () => { stripeCalls.push(1); return { id: 'cs_x', url: 'https://x' }; } } } });
const sent = [];
setEmailSinkForTests(async (m) => { sent.push(m); });
await migrate();
await loadSettings();
await query(`insert into bikes (number, name, lockbox_number, lockbox_code) values (1,'Kymco Agility','L1','1234'),(2,'Kymco Agility','L2','5678')`);
const server = createApp().listen(0);
const base = `http://localhost:${server.address().port}`;
test.after(() => server.close());

const addDays = (iso, k) => new Date(Date.parse(iso + 'T00:00:00Z') + k * 86400000).toISOString().slice(0, 10);
const PHOTO = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]).toString('base64');
const settle = () => new Promise((r) => setTimeout(r, 200));
const start = addDays(todayLocal(), 5), end = addDays(todayLocal(), 7);
let cookie = '';
const admin = (p, opts = {}) => fetch(base + '/api/admin' + p, { ...opts, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(opts.headers || {}) } });

async function request(bikeIds) {
  const q = quote(start, end, bikeIds.length);
  const res = await fetch(base + '/api/bookings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      start, end, bikeIds, name: 'Jo Rider', dob: '1995-04-02', phone: '0400 111 222', email: 'jo@example.com',
      licNumber: 'ABC123', licType: 'Full car licence', lic12m: 'Yes', accidents: 'No', restrictions: 'No',
      accepted: allItemIds(buildAgreement(q)), signatureName: 'Jo Rider', signatureDate: todayLocal(),
      licencePhotos: bikeIds.map(() => PHOTO),
    }),
  });
  return { res, data: await res.json() };
}

test('the booking page is told payment is off; the agreement has no lockbox or online payment', async () => {
  const c = await fetch(base + '/api/config').then((r) => r.json());
  assert.equal(c.onlinePayment, false);
  const agr = await fetch(`${base}/api/agreement?start=${start}&end=${end}&count=1`).then((r) => r.json());
  const text = JSON.stringify(agr.sections);
  assert.doesNotMatch(text, /lockbox|paid online|held on my card/i);
  assert.match(text, /Payment is arranged when Airlie Scooter Hire confirms my booking/);
});

test('a request: no Stripe, scooter held, owner gets the number to call, customer told we will call', async () => {
  sent.length = 0;
  const { res, data } = await request([1]);
  assert.equal(res.status, 201, JSON.stringify(data));
  assert.equal(data.requested, true);
  assert.equal(data.checkoutUrl, undefined);
  assert.equal(stripeCalls.length, 0);
  const [b] = await query('select * from bookings where id = $1', [data.bookingId]);
  assert.equal(b.status, 'requested');

  const avail = await fetch(`${base}/api/availability?start=${start}&end=${end}&count=1`).then((r) => r.json());
  assert.deepEqual(avail.bikes.map((x) => x.number), [2], 'bike 1 is held for the request');

  await settle();
  const owner = sent.find((m) => m.to === 'owner@example.com');
  const customer = sent.find((m) => m.to === 'jo@example.com');
  assert.match(owner.subject, /^Booking request: Jo Rider – Bike 1 – .* – \$180$/);
  assert.match(owner.html, /tel:0400111222/);
  assert.match(owner.html, /Nothing has been paid/);
  assert.match(customer.subject, /Booking request received/);
  assert.match(customer.html, /We'll call you on <b>0400 111 222<\/b>/);
  for (const m of [owner, customer]) assert.doesNotMatch(m.html + m.text, /lockbox|1234/i, 'no lockbox details');
});

test('admin: requests are listed; confirm marks it booked (counted as paid) without sending the lockbox email', async () => {
  const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '1357' }) });
  cookie = login.headers.get('set-cookie').split(';')[0];
  const list = await admin('/overview').then((r) => r.json());
  const reqs = (list.bookings || []).filter((x) => x.status === 'requested');
  assert.equal(reqs.length, 1);
  const id = reqs[0].id;
  assert.equal((await admin(`/bookings/${id}`).then((r) => r.json())).status, 'requested');

  sent.length = 0;
  const r = await admin(`/bookings/${id}/confirm`, { method: 'POST' });
  assert.equal(r.status, 200);
  const [b] = await query('select * from bookings where id = $1', [id]);
  assert.equal(b.status, 'confirmed');
  assert.ok(b.paid_at);
  await retryUnsentConfirmations();
  assert.equal(sent.length, 0, 'no lockbox confirmation email');
  assert.equal((await admin(`/bookings/${id}/confirm`, { method: 'POST' })).status, 400, 'only requests');
});

test('admin: cancelling a request frees the scooter', async () => {
  const { data } = await request([2]);
  const r = await admin(`/bookings/${data.bookingId}/cancel`, { method: 'POST' });
  assert.equal(r.status, 200);
  const avail = await fetch(`${base}/api/availability?start=${start}&end=${end}&count=1`).then((x) => x.json());
  assert.deepEqual(avail.bikes.map((x) => x.number), [2]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.LOCAL_DB_DIR = ':memory:';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-phone-'));
process.env.ADMIN_PIN = '2468';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.OWNER_NOTIFY_EMAIL = 'owner@example.com';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL; else delete process.env.DATABASE_URL;
delete process.env.RESEND_API_KEY;
const { migrate, query } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { todayLocal } = await import('../src/pricing.js');
const { loadSettings } = await import('../src/settings.js');
const { setEmailSinkForTests } = await import('../src/email.js');
const { retryUnsentConfirmations } = await import('../src/notify.js');
const { weekIncome } = await import('../src/routes/admin.js');

const sent = [];
setEmailSinkForTests(async (m) => { sent.push(m); });
await migrate();
await loadSettings();
await query(`insert into bikes (number, name) values (1,'Kymco Agility 50cc'),(2,'Kymco Like 50cc')`);
const server = createApp().listen(0);
const base = `http://localhost:${server.address().port}`;
test.after(() => server.close());

const addDays = (iso, k) => new Date(Date.parse(iso + 'T00:00:00Z') + k * 86400000).toISOString().slice(0, 10);
let cookie = '';
const admin = (p, opts = {}) => fetch(base + '/api/admin' + p, { ...opts, headers: { 'Content-Type': 'application/json', Cookie: cookie } });
const [bike1] = await query('select id from bikes where number = 1');
const start = addDays(todayLocal(), 10), end = addDays(todayLocal(), 16);

test('phone booking: 7 days at $45 = $315, holds the scooter, counts as income, sends no email', async () => {
  const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '2468' }) });
  cookie = login.headers.get('set-cookie').split(';')[0];
  sent.length = 0;
  const r = await admin(`/bikes/${bike1.id}/bookings`, { method: 'POST', body: JSON.stringify({ name: 'Sam Caller', phone: '0400 222 333', start, end, dailyRate: '45' }) });
  const out = await r.json();
  assert.equal(r.status, 201, JSON.stringify(out));
  assert.deepEqual([out.days, out.rent], [7, 31500]);

  const avail = await fetch(`${base}/api/availability?start=${start}&end=${start}&count=1`).then((x) => x.json());
  assert.deepEqual(avail.bikes.map((x) => x.number), [2], 'bike 1 is taken');

  const ov = await admin('/overview').then((x) => x.json());
  const b = ov.bookings.find((x) => x.id === out.id);
  assert.equal(b.source, 'phone');
  assert.equal(b.dailyRate, 4500);
  assert.equal(ov.bikes.find((x) => x.number === 1).income.allTime, 31500);

  await retryUnsentConfirmations();
  assert.equal(sent.length, 0);

  const clash = await admin(`/bikes/${bike1.id}/bookings`, { method: 'POST', body: JSON.stringify({ name: 'Other', start: end, end: addDays(end, 2), dailyRate: 60 }) });
  assert.equal(clash.status, 409);
});

test('removing a phone booking frees the scooter; online bookings cannot be removed this way', async () => {
  const ov = await admin('/overview').then((x) => x.json());
  const b = ov.bookings.find((x) => x.source === 'phone');
  assert.equal((await admin(`/bookings/${b.id}/remove`, { method: 'POST' })).status, 200);
  const avail = await fetch(`${base}/api/availability?start=${start}&end=${start}&count=1`).then((x) => x.json());
  assert.deepEqual(avail.bikes.map((x) => x.number), [1, 2]);
  assert.equal((await admin(`/bookings/${b.id}/remove`, { method: 'POST' })).status, 400);
});

test('this week: rent spread over the days inside Monday to Sunday, plus long-term rent', () => {
  // Wednesday 2 Dec 2026 → week Mon 30 Nov to Sun 6 Dec.
  const today = '2026-12-02';
  const bookings = [
    { status: 'confirmed', paid_at: new Date(), days: 7, rent_amount: 31500, start_date: '2026-12-02', end_date: '2026-12-08', delivery_amount: 0 }, // 5 days in week
    { status: 'requested', paid_at: null, days: 2, rent_amount: 12000, start_date: '2026-12-03', end_date: '2026-12-04', delivery_amount: 0 },   // not counted
    { status: 'returned', paid_at: new Date(), days: 2, rent_amount: 12000, start_date: '2026-11-29', end_date: '2026-11-30', delivery_amount: 1000 }, // 1 day in week, delivery last week
  ];
  const rentals = [{ weekly_rate: 15000, start_date: '2026-11-01', end_date: null }];
  const w = weekIncome(today, bookings, rentals);
  assert.deepEqual([w.from, w.to], ['2026-11-30', '2026-12-06']);
  assert.equal(w.hire, 22500 + 6000);
  assert.equal(w.longTerm, 15000);
  assert.equal(w.total, 43500);
  assert.equal(w.perDay, Math.round(43500 / 7));
});

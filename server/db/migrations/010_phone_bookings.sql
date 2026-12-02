-- Where a booking came from: 'online' (booking page) or 'phone' (taken by the owner and added in the admin page).
-- Phone bookings count as income and hold the scooter, but get no emails and aren't counted in the website stats.
alter table bookings add column if not exists source text not null default 'online';

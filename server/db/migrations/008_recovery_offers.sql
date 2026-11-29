-- "Didn't finish booking" follow-up: one 15% off email, and bookings made with that offer.
alter table bookings add column if not exists recovery_sent_at timestamptz;
alter table bookings add column if not exists offer_from text;          -- id of the abandoned booking whose offer was used
alter table bookings add column if not exists discount_amount integer not null default 0;  -- cents taken off the rent

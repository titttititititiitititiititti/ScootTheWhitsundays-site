-- 'requested': sent from the booking page while online payment is switched off.
-- The bikes are held for it until the owner confirms (after calling) or cancels it in the admin page.
alter table bookings drop constraint bookings_status_check;
alter table bookings add constraint bookings_status_check
  check (status in ('requested', 'pending_payment', 'awaiting_bond', 'confirmed', 'active', 'returned',
                    'bond_released', 'cancelled'));

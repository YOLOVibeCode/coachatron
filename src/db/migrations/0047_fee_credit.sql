-- A lower Coachatron fee at checkout (SPEC.md section 9.6). A coach can hold
-- fee credit. When a parent pays that coach, the app reserves some of it and
-- asks the relay for the checkout with a lower application fee. Nothing here
-- is money: no row is paid out, moved or held for anyone, and Coachatron
-- still never holds funds. The fee taken from each payment is recorded.

-- What the paid event said about the checkout a payment came from, kept with
-- the time it was paid (migration 0038), so a fee record that was not
-- written when the event arrived can be written later.
--   checkout_ref, order_ref: the relay refs the event carried. Null when it
--           carried none.
--   mode: the event mode, test or live, or unknown when it named neither.
--           Null on a row written before this migration.
--   from_payment_id: the event named the payment by a payment ref of its own
--           (refs.paymentId). False when the payment is known only by its
--           order ref or its event id.
alter table payment_receipt add column if not exists checkout_ref text;
alter table payment_receipt add column if not exists order_ref text;
alter table payment_receipt add column if not exists mode text;
alter table payment_receipt add column if not exists from_payment_id boolean;

-- One row per checkout the app asks the relay for itself: one with a lower
-- fee, or a rate reading (a checkout asked for without a fee, to learn the
-- fee the relay takes by default). Every other checkout is a signed buy link
-- and has no row here.
--   coach_id: the coach being paid.
--   booking_id: the booking the parent is paying for.
--   buyer_ref: the buyer ref the checkout carries, the same text a signed buy
--           link carries: the booking, the way to pay, the item and the
--           amount.
--   amount_cents: what the parent is asked to pay.
--   full_fee_cents: the fee at the standard rate, rounded down.
--   fee_bps: the fee asked for, in basis points. Null for a rate reading,
--           which asks for none.
--   fee_cents: the fee the relay answered. Null until it answers.
--   use_cents: how much of the coach's fee credit this checkout reserves:
--           the standard fee less the fee asked for. 0 for a rate reading.
--   status: held while the reservation stands, spent once a payment made
--           through this checkout arrived, void when no payment can come
--           (the relay made no checkout, or the checkout expired).
--   idem_key: the idempotency key sent to the relay, random for each row.
--   checkout_ref, order_ref: the relay refs for the checkout it made. Once
--           written they are never overwritten.
--   live: the coach's payment account takes live money (false: test money).
--   checked: the relay's answer passed every check, so the parent was sent
--           to this checkout and a second tap may be sent to it again.
--   payment_ref: the payment that spent it.
--   held_until: when a reservation nobody paid stops counting.
--   created_at: when the row was reserved.
--   answered_at: when the relay answered with a checkout.
--   settled_at: when the payment that spent it was recorded.
create table if not exists fee_checkout (
  id serial primary key,
  coach_id integer not null references coach(id),
  booking_id integer not null references booking(id),
  buyer_ref text not null,
  amount_cents integer not null,
  full_fee_cents integer not null,
  fee_bps integer,
  fee_cents integer,
  use_cents integer not null default 0,
  status text not null default 'held',
  idem_key text not null,
  checkout_ref text,
  order_ref text,
  live boolean not null,
  checked boolean not null default false,
  payment_ref text,
  held_until timestamptz not null,
  created_at timestamptz not null default now(),
  answered_at timestamptz,
  settled_at timestamptz,
  constraint fee_checkout_status check (status in ('held', 'spent', 'void'))
);
create unique index if not exists fee_checkout_idem_key on fee_checkout (idem_key);
create unique index if not exists fee_checkout_checkout_ref on fee_checkout (checkout_ref) where checkout_ref is not null;
create index if not exists fee_checkout_coach on fee_checkout (coach_id);
create index if not exists fee_checkout_booking on fee_checkout (booking_id);
create index if not exists fee_checkout_order_ref on fee_checkout (order_ref);

-- The fee Coachatron took from a payment: one row per payment, written when
-- its paid event is handled, whether the payment booked or was kept for the
-- coach.
--   payment_ref: the relay ref for the payment, as on booking.charge_id.
--   coach_id: the coach who was paid.
--   amount_cents: what the parent paid.
--   fee_cents: the fee. Null when it is not known.
--   fee_source: where fee_cents comes from. checkout: the fee the relay
--           answered for the checkout the payment was made through
--           (fee_checkout_id). rate: worked out from the standard rate,
--           rounded down, for a payment made through a signed buy link.
--           unknown: the event did not say which checkout was paid and the
--           booking had one with a lower fee, so nobody can say.
--   live: the payment was live money (false: test money).
--   from_payment_id: the event named the payment by a payment ref of its
--           own. A refund names a payment that way.
--   fee_checkout_id: the checkout the payment was made through, when the app
--           asked for it.
--   paid_at: when the parent paid, as the event says.
--   credit_decided_at: when it was settled whether this payment gives
--           anyone fee credit. Today no payment does.
--   recorded_at: when this row was written.
create table if not exists payment_fee (
  payment_ref text primary key,
  coach_id integer not null references coach(id),
  amount_cents integer not null,
  fee_cents integer,
  fee_source text not null,
  live boolean not null,
  from_payment_id boolean not null,
  fee_checkout_id integer references fee_checkout(id),
  paid_at timestamptz not null,
  credit_decided_at timestamptz,
  recorded_at timestamptz not null default now(),
  constraint payment_fee_source check (fee_source in ('checkout', 'rate', 'unknown'))
);
create index if not exists payment_fee_coach on payment_fee (coach_id);

-- Fee credit a coach holds: a ledger, one row per grant or correction. What
-- a coach can use is worked out from these rows, the reservations in
-- fee_checkout and the refund table each time it is needed. It is stored
-- nowhere.
--   coach_id: the coach who holds it.
--   source: invite and welcome are not written by anything yet. adjust is a
--           correction a person makes by hand.
--   source_coach_id: for an invite row, the coach whose payment it came from.
--   payment_ref: the payment it came from, when it came from one. While that
--           payment is refunded the row does not count.
--   level: always 1.
--   fee_cents, rate_bps: for an invite row, the fee Coachatron took from
--           that payment and the share of it this row is.
--   amount_cents: the credit, in cents. An adjust row may be negative.
--   live: for a row that came from a payment, whether that payment was live
--           money. Null for a welcome or adjust row, which counts in test and
--           live alike.
--   usable_at: when it can first be used.
--   note: why an adjust row was made.
--   created_at: when the row was written.
create table if not exists fee_credit (
  id serial primary key,
  coach_id integer not null references coach(id),
  source text not null,
  source_coach_id integer references coach(id),
  payment_ref text,
  level smallint not null default 1,
  fee_cents integer,
  rate_bps integer,
  amount_cents integer not null,
  live boolean,
  usable_at timestamptz not null,
  note text,
  created_at timestamptz not null default now(),
  constraint fee_credit_source check (source in ('invite', 'welcome', 'adjust')),
  constraint fee_credit_one_level check (level = 1)
);
create unique index if not exists fee_credit_payment_level on fee_credit (payment_ref, level) where payment_ref is not null;
create unique index if not exists fee_credit_one_welcome on fee_credit (coach_id) where source = 'welcome';
create index if not exists fee_credit_coach on fee_credit (coach_id);

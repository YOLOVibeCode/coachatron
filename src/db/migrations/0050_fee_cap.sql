-- Never more than a set amount of Coachatron fees in a calendar month, per
-- coach (PLATFORM_FEE_CAP_CENTS, SPEC.md section 9.3). A checkout that
-- would pass it asks the relay for a lower fee, and a week after each month
-- ends anything taken above it becomes fee credit (source cap), so it comes
-- off the coach's next fees. Nothing is paid out.

-- fee_checkout.cap_off_cents: how much the cap took off this checkout's
--   fee, apart from use_cents (fee credit), so the cap never uses credit.
alter table fee_checkout add column if not exists cap_off_cents integer not null default 0;

-- payment_fee.month_cap_cents: the monthly cap in force when the payment's
--   fee was recorded. Null when there was none: such a payment neither
--   counts toward a cap nor is given anything back.
-- payment_fee.cap_settled_at: when the month the payment falls in was
--   settled against the cap (fee_cap_month).
alter table payment_fee add column if not exists month_cap_cents integer;
alter table payment_fee add column if not exists cap_settled_at timestamptz;
create index if not exists payment_fee_cap_due on payment_fee (paid_at) where month_cap_cents is not null and cap_settled_at is null;

-- fee_credit: source cap is what a month took above the cap. period names
--   that month (YYYY-MM, in the coach's time zone), one row a month at most.
alter table fee_credit add column if not exists period text;
alter table fee_credit drop constraint if exists fee_credit_source;
alter table fee_credit add constraint fee_credit_source check (source in ('invite', 'welcome', 'adjust', 'cap'));
create unique index if not exists fee_credit_one_cap_a_month on fee_credit (coach_id, period) where source = 'cap';

-- One row for each coach's month that was settled against the cap, whether
-- or not it went over: what counted toward it, the cap, and what went over
-- (the cap fee_credit row, when above 0). A month is settled once.
create table if not exists fee_cap_month (
  coach_id integer not null references coach(id),
  period text not null,
  counted_cents integer not null,
  cap_cents integer not null,
  over_cents integer not null,
  settled_at timestamptz not null,
  primary key (coach_id, period)
);

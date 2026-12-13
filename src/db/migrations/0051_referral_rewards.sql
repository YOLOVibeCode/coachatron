-- Referral rewards (coach invite earnings): outbound invites and 5% ledger.

create table if not exists coach_referral_send (
  id serial primary key,
  inviter_id integer not null references coach(id),
  contact_kind text not null check (contact_kind in ('email', 'phone')),
  contact_value text not null,
  sent_at timestamptz not null default now()
);
create index if not exists coach_referral_send_inviter on coach_referral_send (inviter_id, sent_at desc);

create table if not exists coach_referral_earn (
  id serial primary key,
  inviter_id integer not null references coach(id),
  invitee_coach_id integer not null references coach(id),
  payment_ref text not null unique,
  gross_cents integer not null check (gross_cents >= 0),
  reward_cents integer not null check (reward_cents >= 0),
  paid_at timestamptz not null
);
create index if not exists coach_referral_earn_inviter on coach_referral_earn (inviter_id);
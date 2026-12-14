-- Coach invite links (SPEC.md section 9.6): a coach who can take payments
-- gets a link, coachatron.com/i/<code>, and sends it to a coach they know.
-- Coachatron sends nothing for it.

-- A coach's link. One row per coach, and the row is kept.
--   code: the link's key. Null while the link is off. Getting or replacing
--           a link writes a new code on the same row, so the address before
--           stops working at once.
--   rules_version: the invite rules the coach read when they last got or
--           replaced the link.
--   admit_limit: how many sign-ups this coach's link lets in while sign-up
--           is invite-only. Null means the default (COACH_INVITE_LIMIT).
--   created_at: when the coach first got a link.
--   off_at: when the coach turned the link off. Null while it is on.
create table if not exists coach_invite (
  coach_id integer primary key references coach(id),
  code text,
  rules_version text not null,
  admit_limit integer,
  created_at timestamptz not null default now(),
  off_at timestamptz
);
create unique index if not exists coach_invite_code on coach_invite (code);

-- Who invited whom: one row per coach who signed up with another coach's
-- link, written with the account.
--   inviter_id: the coach whose link it was.
--   level: always 1. A coach's link records the coach they invited and
--           nothing beyond that.
--   opened_gate: the link is what let this coach sign up, because sign-up
--           was invite-only and their phone and email were not on the list.
--           Only these rows count toward admit_limit.
--   notice_version, notice_at, ended_at: not written yet.
create table if not exists coach_inviter (
  coach_id integer primary key references coach(id),
  inviter_id integer not null references coach(id),
  level smallint not null default 1,
  opened_gate boolean not null default false,
  notice_version text,
  notice_at timestamptz,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  constraint coach_inviter_one_level check (level = 1),
  constraint coach_inviter_not_self check (coach_id <> inviter_id)
);
create index if not exists coach_inviter_inviter on coach_inviter (inviter_id);

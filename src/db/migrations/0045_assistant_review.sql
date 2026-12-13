-- A text that proposes a change carries a link. The token signs the coach
-- straight into the schedule, where the proposal is waiting to be kept or
-- dropped. The token lasts as long as the proposal.
alter table assistant_pending add column if not exists review_token text;
create unique index if not exists assistant_pending_review_token on assistant_pending (review_token);

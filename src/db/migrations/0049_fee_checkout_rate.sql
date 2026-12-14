-- The rate each checkout was asked at (docs/PLATFORM.md section 2.2, the
-- rate guard). Coachatron's fee is set per environment (PLATFORM_FEE_BPS,
-- together with the relay Connect row's app_fee_bps), and it can change:
-- 5% became 2% on 2026-12-03. A rate reading only says whether the relay
-- takes the rate the app works with when both were the same rate, so the
-- guard reads only readings taken at the rate in force now.
--   rate_bps: platformFeeBps() when the row was written. Null on a row from
--           before this migration, which the guard never reads again: the
--           next checkout large enough is a new reading.
alter table fee_checkout add column if not exists rate_bps integer;

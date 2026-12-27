-- Pack/plan purchase started from Session packs Book, not session checkout upsell.
alter table booking add column if not exists checkout_offer_mode text
  check (checkout_offer_mode is null or checkout_offer_mode in ('package', 'plan'));
alter table booking add column if not exists checkout_offer_item_id integer;
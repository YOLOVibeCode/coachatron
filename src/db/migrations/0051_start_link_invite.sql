-- The invite page (SPEC.md section 9.6). A coach who opens another coach's
-- invite link can ask for a link to start, texted to their own mobile. The
-- start link then carries the invite, so it still counts when the text is
-- opened on another phone or browser, where the invite cookie is not.
--   inviter_id: the coach whose invite link the start link was asked for
--           on. Null for a start link that answers a text someone sent us,
--           and for one whose person chose to sign up without the invite.
alter table start_link add column if not exists inviter_id integer references coach(id) on delete set null;

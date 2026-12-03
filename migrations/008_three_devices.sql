-- Each link can sign in on up to three devices.
alter table invitation add column uses int not null default 0;
update invitation set uses = 1 where used_at is not null;

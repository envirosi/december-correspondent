-- Links no longer time out: unused ones now last until the paper closes.
update invitation set expires_at = timestamptz '2027-02-01 00:00:00+00' where used_at is null and revoked_at is null;
update session set expires_at = greatest(expires_at, timestamptz '2027-02-01 00:00:00+00') where revoked_at is null;

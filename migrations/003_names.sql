-- One invite code for each group. Whoever has it can save and read names.
CREATE TABLE invites (
  group_id bigint PRIMARY KEY,
  code text NOT NULL
);

-- Typed by people themselves and not checked. The first one for an address stays.
CREATE TABLE names (
  group_id bigint NOT NULL REFERENCES invites ON DELETE CASCADE,
  address text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (group_id, address)
);

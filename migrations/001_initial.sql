-- How far the indexer has read. Only ever one row.
CREATE TABLE indexer (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  contract_id text NOT NULL,
  -- Nothing that was due before this moment sends an alert.
  started_at timestamptz NOT NULL,
  -- Where the RPC says to read from next. Null before the first read.
  cursor text,
  -- The close time of the last ledger seen while fully caught up.
  synced_at timestamptz
);

-- Everything below, up to the devices, is worked out from these events.
CREATE TABLE events (
  -- Ids sort in the order things happened, but only when compared as bytes.
  id text COLLATE "C" PRIMARY KEY,
  type text NOT NULL,
  collection_id bigint,
  payout_id bigint,
  at timestamptz NOT NULL,
  tx_hash text NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX events_by_collection ON events (collection_id, id DESC);

CREATE TABLE groups (
  id bigint PRIMARY KEY,
  token text NOT NULL
);

CREATE TABLE group_roles (
  address text NOT NULL,
  group_id bigint NOT NULL,
  role text NOT NULL CHECK (role IN ('officer', 'member')),
  PRIMARY KEY (address, group_id, role)
);

CREATE TABLE collections (
  id bigint PRIMARY KEY,
  group_id bigint NOT NULL,
  amount numeric(39) NOT NULL,
  target numeric(39) NOT NULL,
  deadline timestamptz NOT NULL
);
CREATE INDEX collections_by_group ON collections (group_id);

CREATE TABLE payers (
  collection_id bigint NOT NULL,
  address text NOT NULL,
  -- True once they were refunded or chipped back.
  has_left boolean NOT NULL DEFAULT false,
  PRIMARY KEY (collection_id, address)
);

CREATE TABLE payouts (
  id bigint PRIMARY KEY,
  collection_id bigint NOT NULL,
  payee text NOT NULL,
  amount numeric(39) NOT NULL,
  note text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'executed', 'failed', 'cancelled')),
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL,
  approved_by text,
  payable_at timestamptz,
  expires_at timestamptz NOT NULL
);
CREATE INDEX payouts_by_collection ON payouts (collection_id, id DESC);

CREATE TABLE devices (
  address text NOT NULL,
  endpoint text NOT NULL,
  p256dh text NOT NULL,
  auth text NOT NULL,
  PRIMARY KEY (address, endpoint)
);
CREATE INDEX devices_by_endpoint ON devices (endpoint);

-- One row for each thing to tell people about.
CREATE TABLE alerts (
  payout_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('approved', 'reminder', 'result')),
  due_at timestamptz NOT NULL,
  -- Set when the alert is copied to each device's queue, which happens once.
  queued_at timestamptz,
  PRIMARY KEY (payout_id, kind)
);
CREATE INDEX alerts_waiting ON alerts (due_at) WHERE queued_at IS NULL;

-- One row for each device an alert goes to.
CREATE TABLE deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payout_id bigint NOT NULL,
  kind text NOT NULL,
  endpoint text NOT NULL,
  address text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  -- Set when it was sent, or refused in a way that trying again cannot fix.
  finished_at timestamptz,
  -- A device gets each alert once, even if two of its wallets paid.
  UNIQUE (payout_id, kind, endpoint),
  FOREIGN KEY (address, endpoint) REFERENCES devices ON DELETE CASCADE
);
CREATE INDEX deliveries_waiting ON deliveries (next_attempt_at) WHERE finished_at IS NULL;
CREATE INDEX deliveries_by_device ON deliveries (address, endpoint);

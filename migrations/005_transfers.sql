-- XLM sent with the relay from one wallet to another. The contract has no events for
-- these, so unlike the rest they cannot be read again.
CREATE TABLE transfers (
  tx_hash text PRIMARY KEY,
  sender text NOT NULL,
  recipient text NOT NULL,
  amount numeric(39) NOT NULL,
  saved_at timestamptz NOT NULL,
  -- Both null until the network confirms it. Ids sort together with those of events.
  id text COLLATE "C" UNIQUE,
  at timestamptz
);
CREATE INDEX transfers_by_sender ON transfers (sender, id DESC);
CREATE INDEX transfers_by_recipient ON transfers (recipient, id DESC);
CREATE INDEX transfers_waiting ON transfers (saved_at) WHERE id IS NULL;

CREATE INDEX events_by_member ON events ((data->>'member'), id DESC);
CREATE INDEX events_by_payee ON events ((data->>'payee'), id DESC)
  WHERE type = 'payout_executed';

-- Automatic refunds: how often each payer's was tried, and when to try next.
ALTER TABLE payers
  ADD COLUMN refund_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN next_refund_at timestamptz;

-- Set when so many payers chipped back that the rest no longer add up to the target.
ALTER TABLE collections ADD COLUMN closed_at timestamptz;

-- A collection closes while an approved payout waits, so its alert belongs to that
-- payout, and takes the place of one about it that a phone has not received yet.
ALTER TABLE alerts
  DROP CONSTRAINT alerts_kind_check,
  ADD CONSTRAINT alerts_kind_check
    CHECK (kind IN ('approved', 'reminder', 'result', 'closed'));

-- Hà Giang Booking v3.0 — Package 02A.1 Migration 004: ISO-Week Fee Recognition Timestamp & Single-Fee-Line Constraint

ALTER TABLE partner_external_ledger_entries
  ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ;

ALTER TABLE commission_statement_lines
  ADD COLUMN IF NOT EXISTS recognition_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recognition_basis VARCHAR(48);

-- Guarantee at schema level that a platform booking can NEVER be recognized/billed on more than one statement line across periods
CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_line_single_booking
  ON commission_statement_lines (booking_id)
  WHERE booking_id IS NOT NULL;

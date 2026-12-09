-- Hà Giang Booking v3.0 — Package 02A Migration 002: Partial Unique Indexes & Immutability Triggers

-- 1. Partial unique index preventing any overlapping HELD or CONFIRMED manual unit commitment on the same physical room & night (B01)
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_manual_unit_night
  ON manual_unit_commitments (physical_room_id, stay_date)
  WHERE state IN ('HELD', 'CONFIRMED');

-- 2. Fast lookup indexes for search, holds, outbox worker, and statements
CREATE INDEX IF NOT EXISTS idx_properties_dest_status ON properties (destination_id, status);
CREATE INDEX IF NOT EXISTS idx_inv_room_date ON inventory_days (room_type_id, stay_date);
CREATE INDEX IF NOT EXISTS idx_rate_days_plan_date ON rate_days (rate_plan_id, stay_date);
CREATE INDEX IF NOT EXISTS idx_holds_status_expires ON holds (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_messages (status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_records (expires_at);

-- 3. Immutability trigger on booking_events (Append-Only Audit Trail)
CREATE OR REPLACE FUNCTION fn_forbid_booking_events_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'BOOKING_EVENTS_IMMUTABLE: % on booking_events is strictly forbidden', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_booking_events_immutable ON booking_events;
CREATE TRIGGER trg_booking_events_immutable
  BEFORE UPDATE OR DELETE ON booking_events
  FOR EACH ROW EXECUTE FUNCTION fn_forbid_booking_events_mutation();

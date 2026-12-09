-- Hà Giang Booking — Partner Core Migration 005: per-room-type selling-mode guards (no double-selling by configuration)
-- Invariant: a room type is sold from EXACTLY ONE source.
--   INSTANT_CONFIRM  -> allocated pool in inventory_days, NO physical_rooms ledger.
--   REQUEST_TO_BOOK  -> physical_rooms + manual_unit_commitments, inventory_days must stay 0/0/0.
-- A physical unit belongs to one room type, and its unit_code is unique inside one property.

CREATE OR REPLACE FUNCTION fn_guard_inventory_by_selling_mode()
RETURNS TRIGGER AS $$
DECLARE
  v_mode VARCHAR(24);
BEGIN
  SELECT selling_mode INTO v_mode FROM room_types WHERE id = NEW.room_type_id;
  IF v_mode = 'REQUEST_TO_BOOK'
     AND (NEW.allocated_units <> 0 OR NEW.held_units <> 0 OR NEW.confirmed_units <> 0) THEN
    RAISE EXCEPTION 'HGB_SELLING_CONFLICT: room type % is REQUEST_TO_BOOK; allocated pool must stay 0/0/0', NEW.room_type_id
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_inventory_by_selling_mode ON inventory_days;
CREATE TRIGGER trg_inventory_by_selling_mode
  BEFORE INSERT OR UPDATE ON inventory_days
  FOR EACH ROW EXECUTE FUNCTION fn_guard_inventory_by_selling_mode();

CREATE OR REPLACE FUNCTION fn_guard_physical_room_source()
RETURNS TRIGGER AS $$
DECLARE
  v_mode VARCHAR(24);
  v_prop UUID;
BEGIN
  SELECT selling_mode, property_id INTO v_mode, v_prop FROM room_types WHERE id = NEW.room_type_id;
  IF v_mode <> 'REQUEST_TO_BOOK' THEN
    RAISE EXCEPTION 'HGB_SELLING_CONFLICT: physical units may only belong to REQUEST_TO_BOOK room types (room type % is %)', NEW.room_type_id, v_mode
      USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM physical_rooms pr
      JOIN room_types rt2 ON rt2.id = pr.room_type_id
     WHERE rt2.property_id = v_prop
       AND pr.unit_code = NEW.unit_code
       AND pr.id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'HGB_SELLING_CONFLICT: unit_code % already registered in this property under another room type', NEW.unit_code
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_physical_room_source ON physical_rooms;
CREATE TRIGGER trg_physical_room_source
  BEFORE INSERT OR UPDATE OF room_type_id, unit_code ON physical_rooms
  FOR EACH ROW EXECUTE FUNCTION fn_guard_physical_room_source();

CREATE OR REPLACE FUNCTION fn_guard_selling_mode_switch()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.selling_mode IS DISTINCT FROM OLD.selling_mode THEN
    IF NEW.selling_mode = 'INSTANT_CONFIRM' AND EXISTS (SELECT 1 FROM physical_rooms WHERE room_type_id = NEW.id) THEN
      RAISE EXCEPTION 'HGB_SELLING_CONFLICT: room type % still owns physical units; cannot switch to INSTANT_CONFIRM', NEW.id
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.selling_mode = 'REQUEST_TO_BOOK' AND EXISTS (
      SELECT 1 FROM inventory_days
       WHERE room_type_id = NEW.id
         AND (allocated_units <> 0 OR held_units <> 0 OR confirmed_units <> 0)
    ) THEN
      RAISE EXCEPTION 'HGB_SELLING_CONFLICT: room type % still has allocated pool; cannot switch to REQUEST_TO_BOOK', NEW.id
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_selling_mode_switch ON room_types;
CREATE TRIGGER trg_selling_mode_switch
  BEFORE UPDATE OF selling_mode ON room_types
  FOR EACH ROW EXECUTE FUNCTION fn_guard_selling_mode_switch();

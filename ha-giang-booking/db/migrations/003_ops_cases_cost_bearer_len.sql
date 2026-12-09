-- Hà Giang Booking v3.0 — Package 02A Migration 003: Widen ops_cases.cost_bearer to fit 33-char enum value
ALTER TABLE ops_cases ALTER COLUMN cost_bearer TYPE VARCHAR(48);

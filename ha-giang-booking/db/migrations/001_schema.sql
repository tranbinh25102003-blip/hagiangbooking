-- Hà Giang Booking v3.0 — Package 02A Migration 001: Core Schema (PostgreSQL 16)
-- Strict foreign-key topological order; integer VND; dual-ledger inventory & manual unit commitments.

CREATE TABLE IF NOT EXISTS destinations (
  id UUID PRIMARY KEY,
  slug VARCHAR(48) NOT NULL UNIQUE,
  cluster_code VARCHAR(40) NOT NULL,
  name_vi TEXT NOT NULL,
  name_en TEXT NOT NULL,
  unesco_geopark_zone BOOLEAN NOT NULL DEFAULT false,
  is_pilot_enabled BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS destination_aliases (
  id UUID PRIMARY KEY,
  destination_id UUID NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  alias_normalized VARCHAR(80) NOT NULL UNIQUE,
  admin_note_vi TEXT,
  admin_note_en TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  global_role VARCHAR(32) NOT NULL CHECK (
    global_role IN ('NONE', 'OPS_AGENT', 'SHIFT_LEAD', 'SUPPLY_MANAGER', 'FINANCE_ADMIN', 'PROJECT_OWNER')
  ),
  api_key_sha256 CHAR(64) NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS properties (
  id UUID PRIMARY KEY,
  code VARCHAR(40) NOT NULL UNIQUE,
  destination_id UUID NOT NULL REFERENCES destinations(id),
  subarea_type VARCHAR(32) NOT NULL CHECK (subarea_type IN ('URBAN_CORE', 'OLD_QUARTER_CORE', 'KARST_VILLAGE')),
  name_vi TEXT NOT NULL,
  name_en TEXT NOT NULL,
  legal_entity_name TEXT NOT NULL,
  legal_entity_type VARCHAR(32) NOT NULL CHECK (legal_entity_type IN ('ENTERPRISE', 'HOUSEHOLD_BUSINESS')),
  tax_or_reg_code VARCHAR(40) NOT NULL,
  admin_commune_ward TEXT NOT NULL,
  admin_province TEXT NOT NULL,
  address_detail TEXT NOT NULL,
  gate_lat NUMERIC(9,6) NOT NULL,
  gate_lng NUMERIC(9,6) NOT NULL,
  pickup_lat NUMERIC(9,6) NOT NULL,
  pickup_lng NUMERIC(9,6) NOT NULL,
  walking_from_pickup_m INTEGER NOT NULL DEFAULT 0 CHECK (walking_from_pickup_m >= 0),
  stone_steps_count SMALLINT NOT NULL DEFAULT 0 CHECK (stone_steps_count >= 0),
  vehicle_max_class VARCHAR(24) NOT NULL CHECK (vehicle_max_class IN ('MOTORBIKE_ONLY', 'CAR_7_SEAT', 'VAN_16_SEAT', 'BUS_29_PLUS')),
  late_checkin_cutoff TIME NOT NULL DEFAULT '23:00',
  late_notice_cutoff TIME NOT NULL DEFAULT '20:30',
  has_night_guard BOOLEAN NOT NULL DEFAULT false,
  zero_signal_fallback_vi TEXT NOT NULL,
  zero_signal_fallback_en TEXT NOT NULL,
  primary_contact_label TEXT NOT NULL,
  primary_contact_phone VARCHAR(32) NOT NULL,
  backup_contact_label TEXT NOT NULL,
  backup_contact_phone VARCHAR(32) NOT NULL,
  commission_rate_bps INTEGER NOT NULL DEFAULT 1200 CHECK (commission_rate_bps >= 0 AND commission_rate_bps <= 5000),
  status VARCHAR(24) NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('DRAFT', 'PENDING_REVIEW', 'PUBLISHED', 'SUSPENDED')),
  kill_switch_reason TEXT,
  version BIGINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS property_memberships (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  property_role VARCHAR(32) NOT NULL CHECK (property_role IN ('PARTNER_OWNER', 'PARTNER_RECEPTION', 'PARTNER_FINANCE')),
  PRIMARY KEY (user_id, property_id)
);

CREATE TABLE IF NOT EXISTS property_verifications (
  id UUID PRIMARY KEY,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  field_group VARCHAR(40) NOT NULL,
  verification_source VARCHAR(24) NOT NULL CHECK (verification_source IN ('MOCK_SANDBOX', 'FIELD_VERIFIED', 'HOST_DECLARED', 'LEGAL_REVIEWED')),
  verified_by_user_id UUID REFERENCES users(id),
  verified_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (property_id, field_group)
);

CREATE TABLE IF NOT EXISTS room_types (
  id UUID PRIMARY KEY,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  code VARCHAR(40) NOT NULL UNIQUE,
  name_vi TEXT NOT NULL,
  name_en TEXT NOT NULL,
  selling_mode VARCHAR(24) NOT NULL CHECK (selling_mode IN ('INSTANT_CONFIRM', 'REQUEST_TO_BOOK', 'CLOSED')),
  max_adults SMALLINT NOT NULL CHECK (max_adults >= 1),
  max_children SMALLINT NOT NULL DEFAULT 0 CHECK (max_children >= 0),
  max_total_guests SMALLINT NOT NULL CHECK (max_total_guests >= max_adults),
  night_reception_allowed BOOLEAN NOT NULL DEFAULT false,
  status VARCHAR(20) NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('DRAFT', 'PUBLISHED', 'SUSPENDED')),
  version BIGINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS physical_rooms (
  id UUID PRIMARY KEY,
  room_type_id UUID NOT NULL REFERENCES room_types(id) ON DELETE CASCADE,
  unit_code VARCHAR(40) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (room_type_id, unit_code)
);

CREATE TABLE IF NOT EXISTS inventory_days (
  room_type_id UUID NOT NULL REFERENCES room_types(id) ON DELETE CASCADE,
  stay_date DATE NOT NULL,
  allocated_units INTEGER NOT NULL DEFAULT 0,
  held_units INTEGER NOT NULL DEFAULT 0,
  confirmed_units INTEGER NOT NULL DEFAULT 0,
  stop_sell BOOLEAN NOT NULL DEFAULT false,
  closed_to_arrival BOOLEAN NOT NULL DEFAULT false,
  min_stay_nights SMALLINT NOT NULL DEFAULT 1 CHECK (min_stay_nights >= 1),
  diagnostic_reason_code VARCHAR(48),
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (room_type_id, stay_date),
  CONSTRAINT chk_alloc_non_neg CHECK (allocated_units >= 0 AND held_units >= 0 AND confirmed_units >= 0),
  CONSTRAINT chk_alloc_cap CHECK (confirmed_units + held_units <= allocated_units)
);

CREATE TABLE IF NOT EXISTS rate_plans (
  id UUID PRIMARY KEY,
  room_type_id UUID NOT NULL REFERENCES room_types(id) ON DELETE CASCADE,
  code VARCHAR(24) NOT NULL,
  name_vi TEXT NOT NULL,
  name_en TEXT NOT NULL,
  meal_inclusion VARCHAR(32) NOT NULL CHECK (meal_inclusion IN ('NONE', 'BREAKFAST_2_ADULTS')),
  included_guests SMALLINT NOT NULL DEFAULT 2,
  cancel_free_hours_before_checkin INTEGER NOT NULL DEFAULT 24,
  penalty_type VARCHAR(24) NOT NULL DEFAULT 'FIRST_NIGHT' CHECK (penalty_type IN ('FIRST_NIGHT', 'PERCENTAGE')),
  penalty_value INTEGER NOT NULL DEFAULT 100,
  collect_mode VARCHAR(24) NOT NULL DEFAULT 'PROPERTY_COLLECT' CHECK (collect_mode IN ('PROPERTY_COLLECT')),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  UNIQUE (room_type_id, code)
);

CREATE TABLE IF NOT EXISTS rate_days (
  rate_plan_id UUID NOT NULL REFERENCES rate_plans(id) ON DELETE CASCADE,
  stay_date DATE NOT NULL,
  price_vnd INTEGER NOT NULL CHECK (price_vnd > 0),
  version BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (rate_plan_id, stay_date)
);

CREATE TABLE IF NOT EXISTS fee_rules (
  id UUID PRIMARY KEY,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  room_type_id UUID REFERENCES room_types(id) ON DELETE CASCADE,
  code VARCHAR(40) NOT NULL,
  label_vi TEXT NOT NULL,
  label_en TEXT NOT NULL,
  is_mandatory BOOLEAN NOT NULL,
  charge_basis VARCHAR(32) NOT NULL CHECK (charge_basis IN ('ONCE_PER_CHILD_IN_AGE', 'ONCE_PER_STAY_OPT_IN', 'PER_PERSON_OPTIONAL')),
  min_age SMALLINT,
  max_age SMALLINT,
  amount_vnd INTEGER NOT NULL CHECK (amount_vnd >= 0),
  is_commissionable BOOLEAN NOT NULL,
  UNIQUE (property_id, code)
);

CREATE TABLE IF NOT EXISTS booking_requests (
  id UUID PRIMARY KEY,
  request_code VARCHAR(32) NOT NULL UNIQUE,
  property_id UUID NOT NULL REFERENCES properties(id),
  room_type_id UUID NOT NULL REFERENCES room_types(id),
  rate_plan_id UUID NOT NULL REFERENCES rate_plans(id),
  check_in_date DATE NOT NULL,
  check_out_date DATE NOT NULL,
  adults SMALLINT NOT NULL CHECK (adults >= 1),
  children_ages SMALLINT[] NOT NULL DEFAULT '{}',
  estimated_arrival_window VARCHAR(32),
  guest_name TEXT NOT NULL,
  guest_email TEXT NOT NULL,
  guest_phone TEXT NOT NULL,
  guest_session_id VARCHAR(80) NOT NULL,
  locale VARCHAR(5) NOT NULL DEFAULT 'vi' CHECK (locale IN ('vi', 'en')),
  special_notes TEXT,
  status VARCHAR(32) NOT NULL CHECK (
    status IN ('RECEIVED', 'AWAITING_HOST', 'QUOTED', 'ACCEPTED', 'REVERIFY_REQUIRED', 'DECLINED', 'WITHDRAWN', 'EXPIRED')
  ),
  active_quote_id UUID,
  sla_respond_by TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT chk_req_dates CHECK (check_out_date > check_in_date)
);

CREATE TABLE IF NOT EXISTS holds (
  id UUID PRIMARY KEY,
  booking_request_id UUID NOT NULL REFERENCES booking_requests(id) ON DELETE CASCADE,
  room_type_id UUID NOT NULL REFERENCES room_types(id),
  hold_source VARCHAR(32) NOT NULL CHECK (hold_source IN ('SYSTEM_ALLOCATION', 'MANUAL_HOST_COMMITMENT')),
  committed_by_actor_id UUID REFERENCES users(id),
  committed_by_name VARCHAR(120) NOT NULL,
  commitment_channel VARCHAR(32) NOT NULL CHECK (
    commitment_channel IN ('SYSTEM', 'PARTNER_PORTAL', 'OPS_PHONE_VERIFIED', 'OPS_ZALO_VERIFIED')
  ),
  status VARCHAR(24) NOT NULL CHECK (status IN ('ACTIVE', 'CONSUMED', 'RELEASED_EXPIRED', 'RELEASED_CANCELLED')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS hold_nights (
  hold_id UUID NOT NULL REFERENCES holds(id) ON DELETE CASCADE,
  stay_date DATE NOT NULL,
  room_type_id UUID NOT NULL REFERENCES room_types(id),
  units INTEGER NOT NULL DEFAULT 1 CHECK (units = 1),
  PRIMARY KEY (hold_id, stay_date)
);

CREATE TABLE IF NOT EXISTS quotes (
  id UUID PRIMARY KEY,
  booking_request_id UUID NOT NULL REFERENCES booking_requests(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  hold_id UUID REFERENCES holds(id),
  currency CHAR(3) NOT NULL DEFAULT 'VND' CHECK (currency = 'VND'),
  mandatory_total_vnd INTEGER NOT NULL CHECK (mandatory_total_vnd > 0),
  optional_selected_vnd INTEGER NOT NULL DEFAULT 0 CHECK (optional_selected_vnd >= 0),
  prepay_vnd INTEGER NOT NULL DEFAULT 0 CHECK (prepay_vnd = 0),
  pay_at_property_vnd INTEGER NOT NULL CHECK (pay_at_property_vnd > 0),
  payee_display_name TEXT NOT NULL,
  pricing_fingerprint VARCHAR(80) NOT NULL,
  pricing_snapshot_json JSONB NOT NULL,
  policy_snapshot_json JSONB NOT NULL,
  status VARCHAR(24) NOT NULL CHECK (status IN ('ISSUED', 'ACCEPTED', 'SUPERSEDED', 'EXPIRED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (booking_request_id, version)
);

ALTER TABLE booking_requests
  DROP CONSTRAINT IF EXISTS fk_booking_requests_active_quote;
ALTER TABLE booking_requests
  ADD CONSTRAINT fk_booking_requests_active_quote
  FOREIGN KEY (active_quote_id) REFERENCES quotes(id);

CREATE TABLE IF NOT EXISTS quote_items (
  id UUID PRIMARY KEY,
  quote_id UUID NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  line_type VARCHAR(24) NOT NULL CHECK (line_type IN ('NIGHTLY_ROOM', 'MANDATORY_FEE', 'OPTIONAL_ADDON')),
  stay_date DATE,
  code VARCHAR(40) NOT NULL,
  label_vi TEXT NOT NULL,
  label_en TEXT NOT NULL,
  amount_vnd INTEGER NOT NULL CHECK (amount_vnd >= 0),
  is_commissionable BOOLEAN NOT NULL
);

CREATE TABLE IF NOT EXISTS bookings (
  id UUID PRIMARY KEY,
  booking_code VARCHAR(32) NOT NULL UNIQUE,
  booking_request_id UUID NOT NULL UNIQUE REFERENCES booking_requests(id),
  property_id UUID NOT NULL REFERENCES properties(id),
  room_type_id UUID NOT NULL REFERENCES room_types(id),
  active_quote_id UUID NOT NULL REFERENCES quotes(id),
  amendment_revision INTEGER NOT NULL DEFAULT 0 CHECK (amendment_revision >= 0),
  status VARCHAR(32) NOT NULL CHECK (
    status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'CANCELLED_BY_GUEST', 'CANCELLED_BY_PARTNER', 'RELOCATED', 'NO_SHOW_VERIFIED')
  ),
  partner_ack_at TIMESTAMPTZ,
  partner_ack_by UUID REFERENCES users(id),
  checked_in_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  no_show_verified_at TIMESTAMPTZ,
  penalty_expected_vnd INTEGER NOT NULL DEFAULT 0 CHECK (penalty_expected_vnd >= 0),
  penalty_collected_vnd INTEGER NOT NULL DEFAULT 0 CHECK (penalty_collected_vnd >= 0),
  optional_consumed_vnd INTEGER NOT NULL DEFAULT 0 CHECK (optional_consumed_vnd >= 0),
  fixture_tag VARCHAR(40),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS manual_unit_commitments (
  id UUID PRIMARY KEY,
  physical_room_id UUID NOT NULL REFERENCES physical_rooms(id),
  stay_date DATE NOT NULL,
  hold_id UUID NOT NULL REFERENCES holds(id) ON DELETE CASCADE,
  booking_id UUID REFERENCES bookings(id),
  state VARCHAR(20) NOT NULL CHECK (state IN ('HELD', 'CONFIRMED', 'RELEASED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  released_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS booking_amendments (
  id UUID PRIMARY KEY,
  booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  from_quote_id UUID NOT NULL REFERENCES quotes(id),
  proposed_quote_id UUID NOT NULL REFERENCES quotes(id),
  temp_hold_id UUID REFERENCES holds(id),
  old_check_in_date DATE NOT NULL,
  old_check_out_date DATE NOT NULL,
  new_check_in_date DATE NOT NULL,
  new_check_out_date DATE NOT NULL,
  delta_vnd INTEGER NOT NULL,
  proposed_by_actor VARCHAR(80) NOT NULL,
  status VARCHAR(32) NOT NULL CHECK (
    status IN ('PROPOSED', 'COMMITTED', 'REJECTED_ROLLED_BACK', 'EXPIRED', 'SUPERSEDED')
  ),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS guest_access_tokens (
  id UUID PRIMARY KEY,
  booking_request_id UUID NOT NULL REFERENCES booking_requests(id) ON DELETE CASCADE,
  booking_id UUID REFERENCES bookings(id) ON DELETE CASCADE,
  token_sha256 CHAR(64) NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS idempotency_records (
  actor_fingerprint VARCHAR(140) NOT NULL,
  operation_code VARCHAR(48) NOT NULL,
  resource_scope VARCHAR(96) NOT NULL,
  idempotency_key UUID NOT NULL,
  request_payload_sha256 CHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),
  http_status SMALLINT,
  response_body_json JSONB,
  encrypted_token_envelope TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (actor_fingerprint, operation_code, resource_scope, idempotency_key)
);

CREATE TABLE IF NOT EXISTS booking_events (
  id UUID PRIMARY KEY,
  dedup_key VARCHAR(160) NOT NULL UNIQUE,
  booking_id UUID REFERENCES bookings(id),
  booking_request_id UUID REFERENCES booking_requests(id),
  event_type VARCHAR(48) NOT NULL,
  actor_type VARCHAR(32) NOT NULL,
  actor_id VARCHAR(80) NOT NULL,
  payload_redacted_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS outbox_messages (
  id UUID PRIMARY KEY,
  dedup_key VARCHAR(160) NOT NULL UNIQUE,
  aggregate_type VARCHAR(40) NOT NULL,
  aggregate_id UUID NOT NULL,
  channel VARCHAR(24) NOT NULL CHECK (channel IN ('EMAIL', 'PARTNER_ALERT', 'OPS_ALERT')),
  recipient_redacted VARCHAR(120) NOT NULL,
  recipient_sink_mailbox VARCHAR(120) NOT NULL,
  template_code VARCHAR(48) NOT NULL,
  locale VARCHAR(5) NOT NULL DEFAULT 'vi',
  payload_json JSONB NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED_RETRYING', 'DEAD_LETTER')),
  attempt_count SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  sent_at TIMESTAMPTZ,
  last_error TEXT,
  sandbox_sink_locked BOOLEAN NOT NULL DEFAULT true CHECK (sandbox_sink_locked = true),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS ops_cases (
  id UUID PRIMARY KEY,
  case_code VARCHAR(32) NOT NULL UNIQUE,
  booking_id UUID REFERENCES bookings(id),
  property_id UUID NOT NULL REFERENCES properties(id),
  case_type VARCHAR(40) NOT NULL CHECK (
    case_type IN ('LATE_ARRIVAL', 'OVERBOOKING_RELOCATION', 'WRONG_PIN_REPORT', 'EMAIL_DELIVERY_FAILURE', 'SETTLEMENT_DISPUTE')
  ),
  status VARCHAR(32) NOT NULL CHECK (
    status IN ('OPEN', 'AWAITING_GUEST_CONSENT', 'AWAITING_OWNER_CAP_APPROVAL', 'RESOLVED_RELOCATED', 'RESOLVED_CANCELLED', 'CLOSED')
  ),
  proposed_by_user_id UUID REFERENCES users(id),
  approved_by_user_id UUID REFERENCES users(id),
  relocation_target_property_id UUID REFERENCES properties(id),
  guest_consent_recorded BOOLEAN NOT NULL DEFAULT false,
  price_diff_vnd INTEGER NOT NULL DEFAULT 0,
  cost_bearer VARCHAR(48) CHECK (cost_bearer IN ('PARTNER_FAULT', 'PLATFORM_RESERVE_PENDING_APPROVAL', 'NONE')),
  notes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS partner_external_ledger_entries (
  id UUID PRIMARY KEY,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  period_code VARCHAR(24) NOT NULL,
  external_ref_code VARCHAR(40) NOT NULL,
  booking_code VARCHAR(32),
  stay_status VARCHAR(32) NOT NULL,
  gross_collected_vnd INTEGER NOT NULL CHECK (gross_collected_vnd >= 0),
  notes TEXT,
  UNIQUE (property_id, period_code, external_ref_code)
);

CREATE TABLE IF NOT EXISTS commission_statements (
  id UUID PRIMARY KEY,
  statement_code VARCHAR(40) NOT NULL UNIQUE,
  property_id UUID NOT NULL REFERENCES properties(id),
  period_code VARCHAR(24) NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  total_gross_vnd INTEGER NOT NULL DEFAULT 0,
  total_excluded_optional_vnd INTEGER NOT NULL DEFAULT 0,
  total_commissionable_base_vnd INTEGER NOT NULL DEFAULT 0,
  total_commission_accrued_vnd INTEGER NOT NULL DEFAULT 0,
  total_collected_vnd INTEGER NOT NULL DEFAULT 0,
  total_outstanding_vnd INTEGER NOT NULL DEFAULT 0,
  unmatched_count INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL CHECK (
    status IN ('STATEMENT_DRAFT', 'PARTNER_REVIEW', 'DISPUTED', 'INVOICED', 'PARTIALLY_COLLECTED', 'COLLECTED')
  ),
  assigned_finance_user_id UUID REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (property_id, period_code)
);

CREATE TABLE IF NOT EXISTS commission_statement_lines (
  id UUID PRIMARY KEY,
  statement_id UUID NOT NULL REFERENCES commission_statements(id) ON DELETE CASCADE,
  line_key VARCHAR(80) NOT NULL,
  booking_id UUID REFERENCES bookings(id),
  booking_code VARCHAR(40),
  fixture_tag VARCHAR(40),
  match_status VARCHAR(32) NOT NULL CHECK (
    match_status IN ('MATCHED_BOTH_LEDGERS', 'UNMATCHED_PARTNER_ONLY', 'UNMATCHED_PLATFORM_ONLY')
  ),
  stay_outcome VARCHAR(32) NOT NULL,
  gross_stay_vnd INTEGER NOT NULL DEFAULT 0,
  excluded_optional_vnd INTEGER NOT NULL DEFAULT 0,
  commissionable_base_vnd INTEGER NOT NULL DEFAULT 0,
  commission_rate_bps INTEGER NOT NULL DEFAULT 1200,
  commission_accrued_vnd INTEGER NOT NULL DEFAULT 0,
  commission_collected_vnd INTEGER NOT NULL DEFAULT 0,
  commission_outstanding_vnd INTEGER NOT NULL DEFAULT 0,
  assignee_user_id UUID REFERENCES users(id),
  audit_note TEXT,
  UNIQUE (statement_id, line_key)
);

CREATE TABLE IF NOT EXISTS receivable_ledgers (
  id UUID PRIMARY KEY,
  statement_id UUID NOT NULL UNIQUE REFERENCES commission_statements(id) ON DELETE CASCADE,
  property_id UUID NOT NULL REFERENCES properties(id),
  invoiced_vnd INTEGER NOT NULL CHECK (invoiced_vnd >= 0),
  collected_vnd INTEGER NOT NULL CHECK (collected_vnd >= 0),
  outstanding_vnd INTEGER NOT NULL CHECK (outstanding_vnd >= 0),
  aging_bucket VARCHAR(32) NOT NULL CHECK (aging_bucket IN ('SETTLED', 'CURRENT', '1_7_DAYS', '8_14_DAYS', 'OVER_15_DAYS_ESCALATE')),
  assigned_finance_user_id UUID NOT NULL REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS partner_payout_accounts (
  id UUID PRIMARY KEY,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  bank_name TEXT NOT NULL,
  account_number_masked VARCHAR(40) NOT NULL,
  beneficiary_name TEXT NOT NULL,
  requested_by_user_id UUID NOT NULL REFERENCES users(id),
  verified_by_finance_user_id UUID REFERENCES users(id),
  status VARCHAR(40) NOT NULL DEFAULT 'PENDING_INDEPENDENT_VERIFICATION' CHECK (
    status IN ('PENDING_INDEPENDENT_VERIFICATION', 'ACTIVE', 'REJECTED')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT chk_independent_verifier CHECK (
    verified_by_finance_user_id IS NULL OR verified_by_finance_user_id <> requested_by_user_id
  )
);

CREATE TABLE IF NOT EXISTS consent_records (
  id UUID PRIMARY KEY,
  booking_request_id UUID REFERENCES booking_requests(id) ON DELETE CASCADE,
  subject_hash CHAR(64) NOT NULL,
  purpose VARCHAR(32) NOT NULL CHECK (purpose IN ('BOOKING_EXECUTION', 'MARKETING_FOLLOWUP', 'SURVEY_RESEARCH')),
  granted BOOLEAN NOT NULL,
  policy_version VARCHAR(24) NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

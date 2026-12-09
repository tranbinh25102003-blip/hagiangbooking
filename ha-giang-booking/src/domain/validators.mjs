import { DomainError } from './errors.mjs';
import { canonicalize, sha256Hex } from '../security/crypto-redact.mjs';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function assertValidUuid(val, fieldName = 'Idempotency-Key') {
  if (!val || typeof val !== 'string' || !UUID_V4_RE.test(val.trim())) {
    throw new DomainError('INVALID_REQUEST', {
      message_vi: `${fieldName} phải đúng chuẩn UUID hợp lệ.`,
      message_en: `${fieldName} must be a valid RFC UUID.`
    });
  }
  return val.trim().toLowerCase();
}

export function parseYmdStrict(ymd) {
  if (!ymd || typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return dt;
}

export function formatYmdUtc(dt) {
  return dt.toISOString().slice(0, 10);
}

export function addDaysYmd(ymd, delta) {
  const dt = parseYmdStrict(ymd);
  if (!dt) return null;
  dt.setUTCDate(dt.getUTCDate() + delta);
  return formatYmdUtc(dt);
}

/**
 * Fix 3.6: Unified date validation returning 422 INVALID_DATE_RANGE for both reversed/invalid ranges
 * and past check-in dates relative to businessTodayYmd (Asia/Ho_Chi_Minh).
 */
export function validateAndEnumerateStayDates(checkIn, checkOut, businessTodayYmd) {
  const dIn = parseYmdStrict(checkIn);
  const dOut = parseYmdStrict(checkOut);
  if (!dIn || !dOut || dOut.getTime() <= dIn.getTime()) {
    throw new DomainError('INVALID_DATE_RANGE', { reason: 'CHECKOUT_NOT_AFTER_CHECKIN' });
  }
  if (businessTodayYmd && checkIn < businessTodayYmd) {
    throw new DomainError('INVALID_DATE_RANGE', {
      reason: 'PAST_CHECKIN_DATE',
      message_vi: `Ngày nhận phòng (${checkIn}) đã qua so với ngày hiện hành (${businessTodayYmd}).`,
      message_en: `Check-in date (${checkIn}) is earlier than current business date (${businessTodayYmd}).`
    });
  }
  const nights = Math.round((dOut.getTime() - dIn.getTime()) / 86400000);
  if (nights < 1 || nights > 14) {
    throw new DomainError('INVALID_DATE_RANGE', { reason: 'STAY_LENGTH_OUT_OF_BOUNDS' });
  }
  const stayDates = [];
  for (let i = 0; i < nights; i++) {
    stayDates.push(formatYmdUtc(new Date(dIn.getTime() + i * 86400000)));
  }
  return stayDates;
}

/**
 * Fix 3.1: Single authoritative capacity validator used across Search, Instant Book,
 * Manual Request, Quote Issue/Re-issue, and Amendment Propose.
 * Explicitly checks max_adults, max_children, child age bounds (0..11), AND max_total_guests
 * so 1 adult + 2 children is properly rejected when max_children = 1!
 */
export function validatePartyCapacity(roomType, adults, childrenAges = []) {
  const a = Number(adults);
  if (!Number.isInteger(a) || a < 1) {
    throw new DomainError('INVALID_REQUEST', {
      message_vi: 'Số người lớn phải là số nguyên >= 1.',
      message_en: 'Adults count must be an integer >= 1.'
    });
  }
  if (!Array.isArray(childrenAges)) {
    throw new DomainError('INVALID_REQUEST', {
      message_vi: 'children_ages phải là mảng số tuổi trẻ em.',
      message_en: 'children_ages must be an array of child ages.'
    });
  }
  const normalizedChildren = childrenAges.map((x) => Number(x));
  for (const age of normalizedChildren) {
    if (!Number.isInteger(age) || age < 0 || age > 11) {
      throw new DomainError('CAPACITY_EXCEEDED', {
        message_vi: 'Trẻ em phải từ 0 đến 11 tuổi (từ 12 tuổi trở lên tính là người lớn).',
        message_en: 'Child ages must be integers 0–11 (guests 12+ count as adults).'
      });
    }
  }

  const maxA = Number(roomType.max_adults);
  const maxC = Number(roomType.max_children);
  const maxTot = Number(roomType.max_total_guests);
  const totalGuests = a + normalizedChildren.length;

  if (a > maxA || normalizedChildren.length > maxC || totalGuests > maxTot) {
    throw new DomainError('CAPACITY_EXCEEDED', {
      capacity_limits: {
        max_adults: maxA,
        max_children: maxC,
        max_total_guests: maxTot,
        requested_adults: a,
        requested_children: normalizedChildren.length,
        requested_total: totalGuests
      }
    });
  }
  return { adults: a, childrenAges: normalizedChildren };
}

/**
 * Section 4.1 & AT-11: Evaluates business clock in Asia/Ho_Chi_Minh ('YYYY-MM-DDTHH:MM')
 */
export function parseBusinessClockIct(clockHeaderOrIso, shiftActiveHeader) {
  let ymd;
  let hhmm;
  if (clockHeaderOrIso && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(clockHeaderOrIso)) {
    ymd = clockHeaderOrIso.slice(0, 10);
    hhmm = clockHeaderOrIso.slice(11, 16);
  } else {
    // Convert real current instant to Asia/Ho_Chi_Minh (+07:00)
    const ictMs = Date.now() + 7 * 3600 * 1000;
    const iso = new Date(ictMs).toISOString();
    ymd = iso.slice(0, 10);
    hhmm = iso.slice(11, 16);
  }
  const [h, m] = hhmm.split(':').map(Number);
  const shiftActive = shiftActiveHeader === undefined || shiftActiveHeader === null
    ? (h * 60 + m >= 7 * 60 && h * 60 + m < 22 * 60)
    : (String(shiftActiveHeader) !== 'false' && String(shiftActiveHeader) !== '0');
  return { todayYmd: ymd, hhmm, totalMins: h * 60 + m, shiftActive };
}

export function evaluateManualRequestClock({ todayYmd, hhmm, totalMins, shiftActive }, checkInDate) {
  const isSameNight = checkInDate === todayYmd;
  const nextDayYmd = addDaysYmd(todayYmd, 1);

  // 00:00 - 06:59 ICT -> Desk opens 08:30 TODAY (same calendar day!)
  if (totalMins < 7 * 60) {
    return {
      allowed: true,
      respondByIso: `${todayYmd}T08:30:00+07:00`,
      sla_label_vi: `Trước 08:30 hôm nay (${todayYmd}, Giờ VN)`,
      sla_label_en: `Before 08:30 today (${todayYmd}, ICT)`
    };
  }

  // 07:00 - 21:14 ICT
  if (totalMins < 21 * 60 + 15) {
    if (!shiftActive) {
      if (isSameNight) {
        return {
          allowed: false,
          errorCode: 'OUTSIDE_OPERATING_HOURS',
          reason_vi: `Tạm khuyết nhân sự ca trực lúc ${hhmm} cho yêu cầu nhận phòng ngay tối nay (${todayYmd}).`,
          reason_en: `No active desk operator signed in at ${hhmm} for same-night check-in (${todayYmd}).`
        };
      }
      return {
        allowed: true,
        respondByIso: `${nextDayYmd}T08:30:00+07:00`,
        sla_label_vi: `Trước 08:30 ngày ${nextDayYmd} (Ca kế tiếp)`,
        sla_label_en: `Before 08:30 on ${nextDayYmd} (Next active shift)`
      };
    }
    const replyMins = Math.min(totalMins + 45, 22 * 60);
    const rH = String(Math.floor(replyMins / 60)).padStart(2, '0');
    const rM = String(replyMins % 60).padStart(2, '0');
    return {
      allowed: true,
      respondByIso: `${todayYmd}T${rH}:${rM}:00+07:00`,
      sla_label_vi: `Trước ${rH}:${rM} hôm nay (${todayYmd}, Giờ VN)`,
      sla_label_en: `Before ${rH}:${rM} today (${todayYmd}, ICT)`
    };
  }

  // 21:15 - 23:59 ICT
  if (isSameNight) {
    return {
      allowed: false,
      errorCode: 'OUTSIDE_OPERATING_HOURS',
      reason_vi: `Lúc ${hhmm} (Giờ VN) đã qua mốc cắt 21:15 cho yêu cầu xác nhận thủ công nhận phòng cùng đêm (${todayYmd}).`,
      reason_en: `At ${hhmm} ICT, manual host confirmation is closed past 21:15 cutoff for same-night check-in (${todayYmd}).`
    };
  }

  return {
    allowed: true,
    respondByIso: `${nextDayYmd}T08:30:00+07:00`,
    sla_label_vi: `Trước 08:30 ngày ${nextDayYmd} (Giờ VN)`,
    sla_label_en: `Before 08:30 on ${nextDayYmd} (ICT)`
  };
}

export function evaluateInstantNightGate({ todayYmd, totalMins }, checkInDate, roomType, property) {
  if (checkInDate !== todayYmd) return { allowed: true };
  // Parse property.late_checkin_cutoff ('23:59:00' or '23:00:00')
  const [cH, cM] = String(property.late_checkin_cutoff || '23:59').slice(0, 5).split(':').map(Number);
  const cutoffMins = cH * 60 + cM;
  if (totalMins > cutoffMins && !roomType.night_reception_allowed && !property.has_night_guard) {
    return {
      allowed: false,
      errorCode: 'OUTSIDE_OPERATING_HOURS'
    };
  }
  if (totalMins >= 22 * 60 && !roomType.night_reception_allowed) {
    return {
      allowed: false,
      errorCode: 'OUTSIDE_OPERATING_HOURS'
    };
  }
  return { allowed: true };
}

/**
 * Fix 3.1: Computes exact integer VND breakdown & deterministic pricing_fingerprint.
 * Throws 422 PRICE_MISSING with exact missing_dates if any night lacks a rate_days row.
 */
export function buildPricingCalculation({
  roomTypeCode,
  ratePlanCode,
  checkIn,
  checkOut,
  stayDates,
  rateRowsByDate,
  feeRules,
  childrenAges,
  optInFeeCodes = [],
  optionalQuantities = {},
  cancelFreeHours = 24
}) {
  const missingDates = stayDates.filter((d) => !rateRowsByDate.has(d));
  if (missingDates.length > 0) {
    throw new DomainError('PRICE_MISSING', { missing_dates: missingDates });
  }

  const nightlyItems = stayDates.map((d) => {
    const r = rateRowsByDate.get(d);
    return {
      stay_date: d,
      amount_vnd: Number(r.price_vnd),
      rate_version: Number(r.version)
    };
  });
  const roomSumVnd = nightlyItems.reduce((s, x) => s + x.amount_vnd, 0);

  const mandatoryFees = [];
  const optionalAddons = [];

  for (const rule of feeRules) {
    if (rule.is_mandatory && rule.charge_basis === 'ONCE_PER_CHILD_IN_AGE') {
      const matchingKids = childrenAges.filter(
        (age) => age >= Number(rule.min_age) && age <= Number(rule.max_age)
      );
      if (matchingKids.length > 0) {
        mandatoryFees.push({
          code: rule.code,
          label_vi: rule.label_vi,
          label_en: rule.label_en,
          amount_vnd: matchingKids.length * Number(rule.amount_vnd),
          is_commissionable: rule.is_commissionable
        });
      }
    } else if (rule.is_mandatory && rule.charge_basis === 'ONCE_PER_STAY_OPT_IN') {
      if (optInFeeCodes.includes(rule.code)) {
        mandatoryFees.push({
          code: rule.code,
          label_vi: rule.label_vi,
          label_en: rule.label_en,
          amount_vnd: Number(rule.amount_vnd),
          is_commissionable: rule.is_commissionable
        });
      }
    } else if (!rule.is_mandatory && rule.charge_basis === 'PER_PERSON_OPTIONAL') {
      const qty = Number(optionalQuantities[rule.code] || 0);
      if (qty > 0) {
        optionalAddons.push({
          code: rule.code,
          label_vi: rule.label_vi,
          label_en: rule.label_en,
          quantity: qty,
          amount_vnd: qty * Number(rule.amount_vnd),
          is_commissionable: false
        });
      }
    }
  }

  const mandatoryFeeSum = mandatoryFees.reduce((s, f) => s + f.amount_vnd, 0);
  const optionalSum = optionalAddons.reduce((s, f) => s + f.amount_vnd, 0);
  const mandatoryTotalVnd = roomSumVnd + mandatoryFeeSum;

  const canonicalPricingBasis = {
    room_type_code: roomTypeCode,
    rate_plan_code: ratePlanCode,
    check_in_date: checkIn,
    check_out_date: checkOut,
    nightly: nightlyItems.map((n) => ({ d: n.stay_date, p: n.amount_vnd, v: n.rate_version })),
    mandatory_fees: mandatoryFees.map((f) => ({ c: f.code, a: f.amount_vnd })),
    mandatory_total_vnd: mandatoryTotalVnd
  };
  const pricingFingerprint = 'sha256:' + sha256Hex(canonicalize(canonicalPricingBasis));

  // Free cancel deadline in ICT (+07:00) relative to 14:00 check-in day
  const daysOffset = -Math.floor(cancelFreeHours / 24);
  const cancelDateYmd = addDaysYmd(checkIn, daysOffset);
  const freeCancelUntil = `${cancelDateYmd}T14:00:00+07:00`;

  return {
    nightlyItems,
    mandatoryFees,
    optionalAddons,
    roomSumVnd,
    mandatoryTotalVnd,
    optionalSelectedVnd: optionalSum,
    pricingFingerprint,
    freeCancelUntil,
    pricingSnapshot: {
      currency: 'VND',
      check_in_date: checkIn,
      check_out_date: checkOut,
      nights: stayDates.length,
      nightly_items: nightlyItems,
      mandatory_fees: mandatoryFees,
      optional_addons: optionalAddons,
      mandatory_total_vnd: mandatoryTotalVnd,
      optional_selected_vnd: optionalSum,
      prepaid_vnd: 0,
      pay_at_property_vnd: mandatoryTotalVnd
    },
    policySnapshot: {
      collect_mode: 'PROPERTY_COLLECT',
      cancel_free_hours_before_checkin: cancelFreeHours,
      free_cancel_until_ict: freeCancelUntil,
      penalty_type: 'FIRST_NIGHT',
      timezone: 'Asia/Ho_Chi_Minh'
    }
  };
}

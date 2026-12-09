/* Hà Giang Booking v3.0 (RC2) — Shared Fixture, Pricing, SLA & Transaction Store
 * Used identically by landing_page_ha_giang_booking.html and mobile_screens_vi_en.html.
 * Zero external dependencies. Timezone-safe integer calendar & VND arithmetic.
 */
(function (global) {
  'use strict';

  var STORAGE_KEY = 'hgb_rc2_shared_state_v2';

  var PARTY_PRESETS = {
    '2a1c7': {
      key: '2a1c7',
      adults: 2,
      childrenAges: [7],
      label_vi: '2 người lớn + 1 trẻ 7 tuổi (+100.000 ₫ chăn/nệm phụ)',
      label_en: '2 adults + 1 child age 7 (+100,000 ₫ extra bedding)'
    },
    '2a': {
      key: '2a',
      adults: 2,
      childrenAges: [],
      label_vi: '2 người lớn · Không có trẻ em',
      label_en: '2 adults · No children'
    },
    '2a1c4': {
      key: '2a1c4',
      adults: 2,
      childrenAges: [4],
      label_vi: '2 người lớn + 1 trẻ 4 tuổi (< 6 tuổi miễn phí)',
      label_en: '2 adults + 1 child age 4 (under 6 stays free)'
    },
    '1a2c': {
      key: '1a2c',
      adults: 1,
      childrenAges: [4, 7],
      label_vi: '1 người lớn + 2 trẻ 4 & 7 tuổi (Thử vượt trần 1 trẻ em)',
      label_en: '1 adult + 2 children ages 4 & 7 (Test >1 child limit)'
    },
    '3a': {
      key: '3a',
      adults: 3,
      childrenAges: [],
      label_vi: '3 người lớn (Thử kiểm tra vượt trần 2 người lớn)',
      label_en: '3 adults (Test >2 adults room limit)'
    },
    '2a2c': {
      key: '2a2c',
      adults: 2,
      childrenAges: [4, 9],
      label_vi: 'Gia đình 2 người lớn + 2 trẻ 4 & 9 tuổi (Thử vượt sức chứa)',
      label_en: '2 adults + 2 children ages 4 & 9 (Test max occupancy)'
    }
  };

  var PROPERTIES = {
    'MOCK-HG-01': {
      code: 'MOCK-HG-01',
      cluster: 'ha-giang',
      sellingMode: 'INSTANT_CONFIRM',
      roomTypeCode: 'RM-HG01-DLX',
      maxAdults: 2,
      maxChildren: 1,
      maxTotalGuests: 3,
      name_vi: '[GIẢ LẬP] Khách sạn Sông Lô Gate Hà Giang',
      name_en: '[MOCK] Song Lo Gate Hotel Ha Giang',
      room_vi: 'Deluxe Twin Nhìn Sông (2 Giường Đơn · Tắm khép kín)',
      room_en: 'Deluxe Twin River View (2 Single Beds · En-suite)',
      legalPayee_vi: 'Công ty TNHH Dịch vụ Lưu trú Sông Lô Gate (Trả tại quầy lễ tân)',
      legalPayee_en: 'Song Lo Gate Hospitality Co., Ltd. (Pay at hotel front desk)',
      paymentMethods_vi: 'Tiền mặt VND, chuyển khoản VietQR hoặc thẻ tại POS quầy lễ tân.',
      paymentMethods_en: 'Cash in VND, VietQR transfer, or card at the hotel front-desk POS.',
      adminAddress_vi: 'Số 18 Đường Nguyễn Trãi, Phường Hà Giang 1, Tỉnh Tuyên Quang',
      adminAddress_en: '18 Nguyen Trai St, Ha Giang 1 Ward, Tuyen Quang Province',
      areaSummary_vi: 'Phường Hà Giang 1, Tỉnh Tuyên Quang · Cách Bến xe Hà Giang 1,8 km (~5 phút ô tô)',
      areaSummary_en: 'Ha Giang 1 Ward, Tuyen Quang Province · 1.8 km from Ha Giang Bus Station (~5 min car)',
      verifiedNote_vi: '[Hồ sơ mẫu Sandbox · Mốc kiểm mẫu 04/12/2026] Ô tô 29 chỗ đỗ sát sảnh · Thang máy (0 bậc)',
      verifiedNote_en: '[Sandbox Mock Fixture · Sample check 04 Dec 2026] 29-seat bus stops at lobby · Elevator (0 steps)',
      lateNote_vi: 'Lễ tân trực đến 23:30 · Bảo vệ trực sảnh 24/7 mở cổng bằng mã HGB-* (không cần gọi điện)',
      lateNote_en: 'Reception until 23:30 · 24/7 lobby guard admits guests showing HGB-* pass (no phone call needed)',
      pickupPin: '22.8235, 104.9839',
      gatePin: '22.8235, 104.9839',
      pickupLabel_vi: 'Sảnh chính Số 18 Nguyễn Trãi (Ô tô 4–29 chỗ đỗ sát hiên)',
      pickupLabel_en: 'Main Lobby at 18 Nguyen Trai (4–29 seat vehicles pull right up)',
      gateLabel_vi: 'Quầy lễ tân tầng trệt (0m đi bộ, 0 bậc thang, có đèn biển hiệu sáng suốt đêm)',
      gateLabel_en: 'Ground-floor lobby desk (0m walk, 0 steps, lit signboard all night)',
      zeroSignalFallback_vi: 'Nếu mất cả 4G lẫn sóng thoại: đi thẳng trục Nguyễn Trãi từ Bến xe Hà Giang 1,8 km qua cầu Yên Biên 1, khách sạn nằm bên phải số 18 có biển đèn sáng và bảo vệ trực cửa 24/7.',
      zeroSignalFallback_en: 'If both 4G data and voice signal fail: drive 1.8 km along Nguyen Trai St from Ha Giang Bus Station past Yen Bien 1 Bridge; No. 18 on the right has a 24/7 lit lobby and on-duty guard.',
      primaryContactName: 'Lễ tân ca chính (Mẫu): Hoàng Mai',
      primaryContactPhone: '0912-000-101',
      backupContactName: 'Quản lý trực đêm (Mẫu): Trần Văn Bình',
      backupContactPhone: '0912-000-102',
      cancelHoursBefore: 24
    },
    'MOCK-DV-02': {
      code: 'MOCK-DV-02',
      cluster: 'dong-van',
      sellingMode: 'REQUEST_TO_BOOK',
      roomTypeCode: 'RM-DV02-FAM',
      physicalUnitCode: 'DV02-FAM-01',
      maxAdults: 2,
      maxChildren: 1,
      maxTotalGuests: 3,
      name_vi: '[GIẢ LẬP] Nhà Đá Bản Cổ Đồng Văn Homestay',
      name_en: '[MOCK] Ban Co Stone House Homestay Dong Van',
      room_vi: 'Phòng Gia Đình Trình Tường Khép Kín (1 giường 1m8 + 1 nệm 1m2)',
      room_en: 'Private Earthen-Wall Family Room (1 King 1.8m + 1 Mattress 1.2m)',
      legalPayee_vi: 'Hộ kinh doanh Vàng Mí Pó (Trả trực tiếp tại homestay)',
      legalPayee_en: 'Vang Mi Po Household Business (Pay directly at homestay)',
      paymentMethods_vi: 'Tiền mặt VND hoặc chuyển khoản VietQR (Lưu ý: không có máy quẹt thẻ quốc tế POS).',
      paymentMethods_en: 'Cash in VND or VietQR transfer (Note: no international card POS terminal).',
      adminAddress_vi: 'Thôn Bản Cổ, Xã Đồng Văn, Tỉnh Tuyên Quang',
      adminAddress_en: 'Ban Co Hamlet, Dong Van Commune, Tuyen Quang Province',
      areaSummary_vi: 'Thôn Bản Cổ, Xã Đồng Văn, Tỉnh Tuyên Quang · NGOÀI LÕI PHỐ CỔ 1,4 km (~4 phút ô tô)',
      areaSummary_en: 'Ban Co Hamlet, Dong Van Commune, Tuyen Quang · 1.4 km OUTSIDE Old Quarter core (~4 min car)',
      verifiedNote_vi: '[Hồ sơ mẫu Sandbox · Mốc kiểm mẫu 05/12/2026] Phòng & tắm khép kín riêng · Sân đá chung chủ nhà',
      verifiedNote_en: '[Sandbox Mock Fixture · Sample check 05 Dec 2026] Private room & bath · Shared stone courtyard',
      accessNote_vi: 'Ô tô 16 chỗ đỗ Bãi Đầu Dốc Bản Cổ → Đi bộ 85m đường bê tông phẳng + 6 bậc đá',
      accessNote_en: '16-seat van parks at Dau Doc Ban Co lot → 85m flat concrete walk + 6 stone steps',
      lateNote_vi: 'Nhận tiêu chuẩn 14:00–21:00 · Đơn đã xác nhận đến 21:00–23:00 cần báo trước 20:30 để mở đèn cổng phụ',
      lateNote_en: 'Standard check-in 14:00–21:00 · Confirmed arrivals 21:00–23:00 require notice before 20:30 for side-gate lamp',
      pickupPin: '23.2798, 105.3592',
      gatePin: '23.2804, 105.3598',
      pickupLabel_vi: '1. Bãi đỗ Đầu Dốc Bản Cổ (Ô tô 4–16 chỗ đỗ qua đêm)',
      pickupLabel_en: '1. Dau Doc Ban Co Parking Lot (Overnight 4–16 seat parking)',
      gateLabel_vi: '2. Cổng gỗ biển trắng “Nhà Đá Bản Cổ” (Đi bộ 85m bê tông phẳng + 6 bậc đá)',
      gateLabel_en: '2. Wooden gate signed “Nhà Đá Bản Cổ” (85m flat concrete lane + 6 stone steps)',
      zeroSignalFallback_vi: 'Nếu mất sạch cả 4G lẫn sóng thoại di động: từ Bãi đỗ Đầu Dốc đi bộ 85m theo tường đá bên trái tới biển gỗ trắng “Nhà Đá Bản Cổ” (cổng phụ bật đèn vàng cho đơn đã báo trước 20:30). Điểm có điện thoại cố định/Wi-Fi dự phòng: Nhà số 02 Trạm dừng Đầu Dốc (cách bãi đỗ 30m).',
      zeroSignalFallback_en: 'If both 4G data and cellular voice fail: from Dau Doc Parking Lot walk 85m along the left stone wall to the white wooden sign “Nhà Đá Bản Cổ” (yellow side-gate lamp lit for guests who notified before 20:30). Landline/Wi-Fi fallback point: House No. 02 at Dau Doc Junction (30m from lot).',
      primaryContactName: 'Chủ cơ sở (Mẫu): Anh Vàng Mí Pó',
      primaryContactPhone: '0988-000-201',
      backupContactName: 'Người thay thế (Mẫu): Chị Sùng Thị Mỷ',
      backupContactPhone: '0988-000-202',
      cancelHoursBefore: 48
    }
  };

  /* Pure UTC date helpers so browser timezone never shifts YYYY-MM-DD */
  function parseYmd(ymd) {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
    var p = ymd.split('-').map(Number);
    var dt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    if (dt.getUTCFullYear() !== p[0] || dt.getUTCMonth() !== p[1] - 1 || dt.getUTCDate() !== p[2]) return null;
    return dt;
  }

  function formatYmd(dt) {
    var y = dt.getUTCFullYear();
    var m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    var d = String(dt.getUTCDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }

  function addDaysYmd(ymd, delta) {
    var dt = parseYmd(ymd);
    if (!dt) return null;
    dt.setUTCDate(dt.getUTCDate() + delta);
    return formatYmd(dt);
  }

  function formatDmy(ymd) {
    if (!ymd) return '';
    var p = ymd.split('-');
    return p[2] + '/' + p[1] + '/' + p[0];
  }

  function enumerateStayDates(checkIn, checkOut) {
    var dStart = parseYmd(checkIn);
    var dEnd = parseYmd(checkOut);
    if (!dStart || !dEnd || dEnd.getTime() <= dStart.getTime()) return [];
    var nights = Math.round((dEnd.getTime() - dStart.getTime()) / 86400000);
    if (nights > 14) return null; // Pilot cap
    var list = [];
    for (var i = 0; i < nights; i++) {
      var cur = new Date(dStart.getTime() + i * 86400000);
      list.push(formatYmd(cur));
    }
    return list;
  }

  /* Nightly rate lookup:
   * - Saturday 2026-12-26 is intentionally unpriced (null) to test PRICE_MISSING.
   * - Friday (dow 5): RO 800k / BB 920k / DV 800k
   * - Saturday (dow 6): RO 1,000k / BB 1,120k / DV 1,000k
   * - Sun-Thu: RO 700k / BB 820k / DV 700k
   */
  function getNightlyRate(propertyCode, ratePlanCode, stayDate) {
    if (stayDate === '2026-12-26') return null;
    var dt = parseYmd(stayDate);
    if (!dt) return null;
    var dow = dt.getUTCDay(); // 0 Sun .. 5 Fri, 6 Sat
    var base = 700000;
    if (dow === 5) base = 800000;
    if (dow === 6) base = 1000000;
    if (propertyCode === 'MOCK-HG-01' && ratePlanCode === 'BB') {
      return base + 120000;
    }
    return base;
  }

  function getHgRemainingUnits(stayDate, hg18SoldOut) {
    if (stayDate > '2027-01-06') return 0; // Priced in rate_days up to 2027-01-12, but unallocated after 06/01 -> 409 INVENTORY_UNAVAILABLE
    if (stayDate === '2026-12-18') {
      return hg18SoldOut ? 0 : 1;
    }
    return 2;
  }

  function computeChildMandatoryFee(childrenAges) {
    var count6to11 = (childrenAges || []).filter(function (age) {
      return age >= 6 && age <= 11;
    }).length;
    return count6to11 * 100000; // 100,000 VND once per stay per child 6-11
  }

  /* Exact SLA & Same-Night Cutoff Evaluator (Section 4.1) */
  function evaluateManualDeskSla(simClockIso, shiftActive, checkInDate) {
    // simClockIso format: '2026-12-18T14:45'
    var parts = (simClockIso || '2026-12-18T14:45').split('T');
    var todayYmd = parts[0];
    var hm = (parts[1] || '14:45').split(':').map(Number);
    var totalMins = hm[0] * 60 + hm[1];
    var isSameNight = checkInDate === todayYmd;
    var nextDayYmd = addDaysYmd(todayYmd, 1);

    // 00:00 - 06:59 ICT -> Desk opens 07:00 TODAY (NOT tomorrow!)
    if (totalMins < 7 * 60) {
      return {
        allowed: true,
        isAfterHoursBanner: true,
        badge_vi: 'Trước giờ mở ca (' + parts[1] + ') · Trả lời trước 08:30 hôm nay (' + formatDmy(todayYmd) + ')',
        badge_en: 'Before desk open (' + parts[1] + ') · Reply before 08:30 today (' + formatDmy(todayYmd) + ')',
        deadline_vi: 'Trước 08:30 sáng hôm nay, ' + formatDmy(todayYmd) + ' (Giờ VN)',
        deadline_en: 'Before 08:30 AM today, ' + formatDmy(todayYmd) + ' (ICT)'
      };
    }

    // 07:00 - 21:14 ICT
    if (totalMins < 21 * 60 + 15) {
      if (!shiftActive) {
        if (isSameNight) {
          return {
            allowed: false,
            errorCode: 'OUTSIDE_OPERATING_HOURS',
            badge_vi: 'Tạm khuyết người trực · Khóa hỏi phòng đêm nay',
            badge_en: 'No operator on shift · Same-night inquiry locked',
            reason_vi: 'Hiện không có nhân sự mở ca trực để xác minh sổ phòng cho ngay tối nay (' + formatDmy(todayYmd) + '). Vui lòng chọn khách sạn Xác nhận ngay hoặc đổi ngày nhận từ ' + formatDmy(nextDayYmd) + '.',
            reason_en: 'No desk operator is currently signed in to verify tonight’s room ledger (' + formatDmy(todayYmd) + '). Please choose an Instant-Confirm hotel or check in from ' + formatDmy(nextDayYmd) + '.'
          };
        }
        return {
          allowed: true,
          isAfterHoursBanner: true,
          badge_vi: 'Đang chuyển giao ca · Trả lời ở ca kế tiếp',
          badge_en: 'Shift handover · Reply in next active shift',
          deadline_vi: 'Trước 08:30 ngày ' + formatDmy(nextDayYmd) + ' (hoặc ngay khi ca trực mở lại)',
          deadline_en: 'Before 08:30 on ' + formatDmy(nextDayYmd) + ' (or as soon as shift resumes)'
        };
      }

      var replyMins = Math.min(totalMins + 45, 22 * 60);
      var rH = String(Math.floor(replyMins / 60)).padStart(2, '0');
      var rM = String(replyMins % 60).padStart(2, '0');
      var replyHm = rH + ':' + rM;
      return {
        allowed: true,
        isAfterHoursBanner: false,
        badge_vi: 'Cần chủ nhà xác nhận · Trả lời trước ' + replyHm + ' hôm nay',
        badge_en: 'Host confirmation · Reply before ' + replyHm + ' today (ICT)',
        deadline_vi: 'Trước ' + replyHm + ' hôm nay, ' + formatDmy(todayYmd) + ' (Giờ VN)',
        deadline_en: 'Before ' + replyHm + ' today, ' + formatDmy(todayYmd) + ' (ICT)'
      };
    }

    // 21:15 - 23:59 ICT -> Same-night manual request LOCKED; future dates promised 08:30 tomorrow
    if (isSameNight) {
      return {
        allowed: false,
        errorCode: 'OUTSIDE_OPERATING_HOURS',
        badge_vi: 'Đã qua mốc 21:15 · Khóa nhận yêu cầu mới cho đêm ' + formatDmy(todayYmd),
        badge_en: 'Past 21:15 cutoff · Closed for tonight (' + formatDmy(todayYmd) + ')',
        reason_vi: 'OUTSIDE_OPERATING_HOURS: Lúc ' + parts[1] + ' (Giờ VN) đã quá hạn xác nhận thủ công cho lượt nhận phòng ngay đêm ' + formatDmy(todayYmd) + '. Vui lòng chọn khách sạn có nhãn “Xác nhận ngay” (có bảo vệ mở cổng đêm) hoặc đổi ngày nhận sang từ ' + formatDmy(nextDayYmd) + '.',
        reason_en: 'OUTSIDE_OPERATING_HOURS: At ' + parts[1] + ' ICT, manual host confirmation is closed for same-night check-in (' + formatDmy(todayYmd) + '). Choose an “Instant confirm” hotel with night reception or select check-in from ' + formatDmy(nextDayYmd) + '.'
      };
    }

    return {
      allowed: true,
      isAfterHoursBanner: true,
      badge_vi: 'Ngoài ca tối (' + parts[1] + ') · Trả lời trước 08:30 ngày ' + formatDmy(nextDayYmd),
      badge_en: 'After desk hours (' + parts[1] + ') · Reply before 08:30, ' + formatDmy(nextDayYmd),
      deadline_vi: 'Trước 08:30 sáng ngày ' + formatDmy(nextDayYmd) + ' (Giờ VN)',
      deadline_en: 'Before 08:30 AM on ' + formatDmy(nextDayYmd) + ' (ICT)'
    };
  }

  /* Evaluate stay availability, capacity, and pricing */
  function evaluateAllStays(state) {
    var todayYmd = (state.simClock || '2026-12-18T14:45').split('T')[0];
    var party = PARTY_PRESETS[state.partyKey] || PARTY_PRESETS['2a1c7'];

    if (state.cluster === 'alias-pavi') {
      return {
        searchOk: false,
        searchErrorCode: 'OUTSIDE_PILOT_CLUSTER',
        party: party,
        nights: 0,
        stayDates: [],
        cards: []
      };
    }

    var dIn = parseYmd(state.checkIn);
    var dOut = parseYmd(state.checkOut);
    if (!dIn || !dOut || dOut.getTime() <= dIn.getTime()) {
      return {
        searchOk: false,
        searchErrorCode: 'INVALID_DATE_RANGE',
        isPastDate: false,
        party: party,
        nights: 0,
        stayDates: [],
        cards: []
      };
    }
    if (state.checkIn < todayYmd) {
      return {
        searchOk: false,
        searchErrorCode: 'INVALID_DATE_RANGE',
        isPastDate: true,
        todayYmd: todayYmd,
        party: party,
        nights: 0,
        stayDates: [],
        cards: []
      };
    }

    var stayDates = enumerateStayDates(state.checkIn, state.checkOut);
    if (!stayDates) {
      return {
        searchOk: false,
        searchErrorCode: 'STAY_TOO_LONG',
        party: party,
        nights: 0,
        stayDates: [],
        cards: []
      };
    }

    var childFeeVnd = computeChildMandatoryFee(party.childrenAges);
    var results = [];

    ['MOCK-HG-01', 'MOCK-DV-02'].forEach(function (code) {
      var prop = PROPERTIES[code];
      if (state.cluster === 'ha-giang' && prop.cluster !== 'ha-giang') return;
      if (state.cluster === 'dong-van' && prop.cluster !== 'dong-van') return;
      if (state.instantOnly && prop.sellingMode !== 'INSTANT_CONFIRM') return;

      var exceedsAdults = party.adults > prop.maxAdults;
      var exceedsChildren = party.childrenAges.length > prop.maxChildren;
      var exceedsTotal = (party.adults + party.childrenAges.length) > prop.maxTotalGuests;
      if (exceedsAdults || exceedsChildren || exceedsTotal) {
        results.push({
          property: prop,
          bookable: false,
          blockCode: 'CAPACITY_EXCEEDED',
          nights: stayDates.length,
          stayDates: stayDates
        });
        return;
      }

      // Check missing prices
      var missingDates = stayDates.filter(function (d) {
        return getNightlyRate(code, 'RO', d) === null;
      });
      if (missingDates.length > 0) {
        results.push({
          property: prop,
          bookable: false,
          blockCode: 'PRICE_MISSING',
          missingDates: missingDates,
          nights: stayDates.length,
          stayDates: stayDates
        });
        return;
      }

      if (code === 'MOCK-HG-01') {
        var minUnits = 99;
        var soldOutDates = [];
        stayDates.forEach(function (d) {
          var u = getHgRemainingUnits(d, state.hg18SoldOut);
          if (u < minUnits) minUnits = u;
          if (u <= 0) soldOutDates.push(d);
        });

        var roNightly = stayDates.map(function (d) {
          return { date: d, vnd: getNightlyRate(code, 'RO', d) };
        });
        var bbNightly = stayDates.map(function (d) {
          return { date: d, vnd: getNightlyRate(code, 'BB', d) };
        });
        var roRoomSum = roNightly.reduce(function (s, x) { return s + x.vnd; }, 0);
        var bbRoomSum = bbNightly.reduce(function (s, x) { return s + x.vnd; }, 0);

        results.push({
          property: prop,
          bookable: soldOutDates.length === 0,
          blockCode: soldOutDates.length > 0 ? 'INVENTORY_UNAVAILABLE' : null,
          soldOutDates: soldOutDates,
          minRemainingUnits: minUnits,
          nights: stayDates.length,
          stayDates: stayDates,
          childFeeVnd: childFeeVnd,
          freeCancelDateDmy: formatDmy(addDaysYmd(state.checkIn, -1)),
          rates: {
            RO: {
              code: 'RO',
              nightly: roNightly,
              roomSumVnd: roRoomSum,
              mandatoryTotalVnd: roRoomSum + childFeeVnd
            },
            BB: {
              code: 'BB',
              nightly: bbNightly,
              roomSumVnd: bbRoomSum,
              mandatoryTotalVnd: bbRoomSum + childFeeVnd
            }
          }
        });
      } else {
        var sla = evaluateManualDeskSla(state.simClock, state.shiftActive, state.checkIn);
        var dvNightly = stayDates.map(function (d) {
          return { date: d, vnd: getNightlyRate(code, 'STD', d) };
        });
        var dvRoomSum = dvNightly.reduce(function (s, x) { return s + x.vnd; }, 0);

        results.push({
          property: prop,
          bookable: sla.allowed,
          blockCode: sla.allowed ? null : sla.errorCode,
          sla: sla,
          nights: stayDates.length,
          stayDates: stayDates,
          childFeeVnd: childFeeVnd,
          freeCancelDateDmy: formatDmy(addDaysYmd(state.checkIn, -2)),
          rates: {
            STD: {
              code: 'STD',
              nightly: dvNightly,
              roomSumVnd: dvRoomSum,
              mandatoryTotalVnd: dvRoomSum + childFeeVnd
            }
          }
        });
      }
    });

    return {
      searchOk: true,
      searchErrorCode: null,
      party: party,
      nights: stayDates.length,
      stayDates: stayDates,
      childFeeVnd: childFeeVnd,
      cards: results
    };
  }

  function makeUuidV4() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function defaultState() {
    return {
      lang: 'vi',
      theme: 'light',
      cluster: 'all',
      checkIn: '2026-12-18',
      checkOut: '2026-12-20',
      partyKey: '2a1c7',
      instantOnly: false,
      carOnly: true,
      selectedHgRate: 'RO',
      dvDinnerAdults: false,
      simClock: '2026-12-18T14:45',
      shiftActive: true,
      hg18SoldOut: false,
      dvQuoteStage: 'none', // 'none' | 'v2_issued'
      activeTransaction: null
    };
  }

  function loadState() {
    var base = defaultState();
    try {
      var raw = global.localStorage ? global.localStorage.getItem(STORAGE_KEY) : null;
      if (raw) {
        var parsed = JSON.parse(raw);
        Object.keys(base).forEach(function (k) {
          if (parsed[k] !== undefined) base[k] = parsed[k];
        });
      }
    } catch (_) {}

    // Apply URL query overrides so links from Landing -> Mobile transfer exact state even over file://
    try {
      var params = new URLSearchParams(global.location.search);
      if (params.get('lang') === 'en' || params.get('lang') === 'vi') base.lang = params.get('lang');
      if (params.get('cluster')) base.cluster = params.get('cluster');
      if (params.get('checkIn')) base.checkIn = params.get('checkIn');
      if (params.get('checkOut')) base.checkOut = params.get('checkOut');
      if (params.get('party') && PARTY_PRESETS[params.get('party')]) base.partyKey = params.get('party');
      if (params.get('rate') === 'RO' || params.get('rate') === 'BB') base.selectedHgRate = params.get('rate');
      if (params.get('instant') === '1') base.instantOnly = true;
      if (params.get('instant') === '0') base.instantOnly = false;
    } catch (_) {}

    return base;
  }

  function saveState(state) {
    try {
      if (global.localStorage) {
        global.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (_) {}
  }

  function clearSavedPass(state) {
    state.activeTransaction = null;
    state.dvQuoteStage = 'none';
    saveState(state);
  }

  function formatVnd(amount, lang) {
    if (typeof amount !== 'number') return '—';
    return amount.toLocaleString(lang === 'en' ? 'en-US' : 'vi-VN') + ' ₫';
  }

  /* Build a 100% standalone HTML file for downloading onto a phone (works in full Airplane Mode) */
  function buildStandalonePassHtml(tx, lang) {
    var prop = PROPERTIES[tx.propertyCode];
    var isVi = lang === 'vi';
    var rateLabel = tx.ratePlanCode === 'BB'
      ? (isVi ? 'Gói Gồm ăn sáng nóng (BB · 2 người lớn)' : 'With Hot Breakfast (BB · 2 adults)')
      : (tx.ratePlanCode === 'QUOTE_V2'
        ? (isVi ? 'Báo giá chủ nhà Quote v2 (Đã gồm trẻ 7 tuổi + Nhận sớm 11:00)' : 'Host Quote v2 (Includes child age 7 + 11:00 early check-in)')
        : (isVi ? 'Gói Chỉ phòng / Tiêu chuẩn (RO)' : 'Room Only / Standard (RO)'));

    return '<!DOCTYPE html><html lang="' + lang + '"><head><meta charset="UTF-8"/>' +
      '<meta name="viewport" content="width=device-width,initial-scale=1.0"/>' +
      '<title>' + tx.bookingCode + ' — Offline Arrival Pass</title>' +
      '<style>' +
      'body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:16px;background:#faf9f6;color:#0f172a;line-height:1.5;}' +
      '.card{max-width:460px;margin:0 auto;background:#fff;border:2px solid #0f766e;border-radius:16px;padding:16px;}' +
      '.badge{display:inline-block;background:#dcfce7;color:#14532d;border:1px solid #86efac;padding:4px 10px;border-radius:8px;font-weight:700;font-size:12px;}' +
      '.mono{font-family:ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums;}' +
      '.box{background:#f1f5f9;border:1px solid #cbd5e1;border-radius:12px;padding:12px;margin-top:12px;font-size:14px;}' +
      'h1{font-size:20px;margin:8px 0 4px;} .muted{color:#334155;font-size:13px;}' +
      '</style></head><body><main class="card">' +
      '<div class="badge">ĐÃ XÁC NHẬN GIỮ PHÒNG · BOOKING CONFIRMED</div>' +
      '<h1 class="mono">' + tx.bookingCode + '</h1>' +
      '<div class="muted">Phiên bản / Version: Quote v' + tx.quoteVersion + ' · Rev ' + tx.amendmentRevision + ' · Lưu lúc / Saved: ' + tx.savedAtIct + '</div>' +
      '<div class="box"><strong>' + prop.name_vi + '</strong><br/><span class="muted">' + prop.name_en + '</span><br/>' +
      'ĐVHC / Legal Address: ' + prop.adminAddress_vi + '<br/>' +
      'Hạng phòng / Room: ' + (isVi ? prop.room_vi : prop.room_en) + '<br/>' +
      'Gói / Plan: ' + rateLabel + '<br/>' +
      'Kỳ lưu trú / Stay: <span class="mono">' + formatDmy(tx.checkIn) + ' → ' + formatDmy(tx.checkOut) + ' (' + tx.nights + ' đêm/nights)</span></div>' +
      '<div class="box"><strong>Tổng bắt buộc / Mandatory Total: <span class="mono">' + formatVnd(tx.mandatoryTotalVnd, lang) + '</span></strong><br/>' +
      'Đã trả trước / Prepaid: <span class="mono">0 ₫</span><br/>' +
      '<strong>Còn thanh toán tại cơ sở / Due at property: <span class="mono">' + formatVnd(tx.mandatoryTotalVnd, lang) + '</span></strong><br/>' +
      '<span class="muted">' + prop.legalPayee_vi + ' · ' + prop.paymentMethods_vi + '</span></div>' +
      '<div class="box"><strong>[VI — Đưa tài xế / người đón đọc]:</strong><br/>' +
      '• Điểm dừng xe (' + prop.pickupPin + '): ' + prop.pickupLabel_vi + '<br/>' +
      '• Cổng vào (' + prop.gatePin + '): ' + prop.gateLabel_vi + '<br/>' +
      '• Khi mất cả 4G lẫn sóng thoại: ' + prop.zeroSignalFallback_vi + '<br/><br/>' +
      '<strong>[EN — Arrival & Zero-Signal Fallback]:</strong><br/>' +
      '• Vehicle drop-off (' + prop.pickupPin + '): ' + prop.pickupLabel_en + '<br/>' +
      '• Entrance gate (' + prop.gatePin + '): ' + prop.gateLabel_en + '<br/>' +
      '• If both 4G & cellular voice fail: ' + prop.zeroSignalFallback_en + '</div>' +
      '<div class="box mono">Liên hệ 1: ' + prop.primaryContactName + ' (' + prop.primaryContactPhone + ')<br/>' +
      'Dự phòng 2: ' + prop.backupContactName + ' (' + prop.backupContactPhone + ')<br/>' +
      'Ca trực Hà Giang Booking (07:00–22:00 ICT): 0219-000-8899</div>' +
      '<p class="muted" style="margin-top:12px;">Hiệu lực tệp đến / Valid until: ' + tx.validUntilIct + '. Xóa tệp này sau chuyến đi nếu dùng thiết bị công cộng. Đây là dữ liệu mẫu Sandbox RC2.</p>' +
      '</main></body></html>';
  }

  global.HGBStore = {
    STORAGE_KEY: STORAGE_KEY,
    PARTY_PRESETS: PARTY_PRESETS,
    PROPERTIES: PROPERTIES,
    parseYmd: parseYmd,
    formatYmd: formatYmd,
    addDaysYmd: addDaysYmd,
    formatDmy: formatDmy,
    enumerateStayDates: enumerateStayDates,
    getNightlyRate: getNightlyRate,
    evaluateManualDeskSla: evaluateManualDeskSla,
    evaluateAllStays: evaluateAllStays,
    makeUuidV4: makeUuidV4,
    defaultState: defaultState,
    loadState: loadState,
    saveState: saveState,
    clearSavedPass: clearSavedPass,
    formatVnd: formatVnd,
    buildStandalonePassHtml: buildStandalonePassHtml
  };
})(window);

export const ERROR_CATALOG = {
  INVENTORY_UNAVAILABLE: {
    http: 409,
    vi: 'Phòng cho kỳ ngày đã chọn vừa hết chỗ hoặc chưa mở phân bổ. Bạn chưa bị thu tiền — vui lòng đổi sang ngày còn phòng hoặc xem cơ sở khác.',
    en: 'This room is sold out or has no open allocation for at least one selected night. You were not charged — please switch dates or view alternatives.',
    next_action: 'SWITCH_TO_AVAILABLE_DATES'
  },
  HOLD_CONFLICT: {
    http: 409,
    vi: 'Căn phòng vật lý này đang được giữ hoặc đã xác nhận cho một đơn khác trong ít nhất một đêm trùng lịch.',
    en: 'This physical room unit is already held or confirmed for another booking on at least one overlapping night.',
    next_action: 'SELECT_ANOTHER_UNIT_OR_DECLINE'
  },
  QUOTE_SUPERSEDED: {
    http: 409,
    vi: 'Báo giá cũ đã được thay thế bằng phiên bản báo giá mới hơn. Vui lòng xem chi tiết cập nhật và đồng ý trên báo giá mới nhất.',
    en: 'This earlier quote has been superseded by a newer quote version. Please review and accept the latest active quote.',
    next_action: 'REVIEW_AND_ACCEPT_LATEST_QUOTE'
  },
  PRICING_VERSION_CONFLICT: {
    http: 409,
    vi: 'Bảng giá, chế độ bán hoặc phiên bản lịch vừa thay đổi. Hệ thống đã tải lại dữ liệu mới nhất để bạn kiểm tra.',
    en: 'Rates, selling mode, or calendar version changed concurrently. Please review the refreshed figures.',
    next_action: 'RELOAD_LATEST_PRICING_OR_CALENDAR'
  },
  REQUEST_ALREADY_CONFIRMED: {
    http: 409,
    vi: 'Yêu cầu đặt phòng này đã được xác nhận trước đó — không tạo đơn trùng.',
    en: 'This booking request is already confirmed — no duplicate booking was created.',
    next_action: 'OPEN_EXISTING_ARRIVAL_PASS'
  },
  BOOKING_ALREADY_CONFIRMED: {
    http: 409,
    vi: 'Đơn đã được xác nhận nên không thể phát hành đè báo giá yêu cầu ban đầu (hãy dùng luồng Đổi lịch).',
    en: 'Booking is already confirmed; initial request quotes can no longer be re-issued (use Amendments instead).',
    next_action: 'PROPOSE_BOOKING_AMENDMENT'
  },
  HOLD_EXCEEDED_ALLOCATION: {
    http: 409,
    vi: 'Không thể giảm số phòng phân bổ xuống thấp hơn tổng số phòng đã cam kết cho khách.',
    en: 'Cannot lower room allocation below total confirmed and active held units.',
    next_action: 'CONTACT_SHIFT_LEAD_IF_EMERGENCY'
  },
  AMENDMENT_INVENTORY_UNAVAILABLE: {
    http: 409,
    vi: 'Đêm mới xin đổi hiện đã hết phòng. Đơn gốc và các đêm cũ của bạn vẫn được giữ nguyên 100%.',
    en: 'Requested new night is unavailable. Your original confirmed booking, price, and dates remain 100% intact.',
    next_action: 'KEEP_ORIGINAL_OR_TRY_OTHER_DATES'
  },
  AMENDMENT_ALREADY_COMMITTED: {
    http: 409,
    vi: 'Đề xuất thay đổi đơn này đã được áp dụng trước đó.',
    en: 'This booking amendment has already been committed.',
    next_action: 'OPEN_UPDATED_ARRIVAL_PASS'
  },
  PASS_NOT_AVAILABLE_UNTIL_CONFIRMED: {
    http: 409,
    vi: 'Yêu cầu đang chờ chủ nhà xác nhận (chưa giữ phòng) nên chưa có Phiếu đến nơi.',
    en: 'Arrival Pass is only issued after a booking is CONFIRMED; pending requests have no room hold yet.',
    next_action: 'WAIT_FOR_HOST_QUOTE'
  },
  QUOTE_EXPIRED: {
    http: 410,
    vi: 'Thời hạn giữ phòng của báo giá đã hết hiệu lực theo đồng hồ máy chủ. Vui lòng yêu cầu kiểm tra lại.',
    en: 'The quote and room hold expired before lock acquisition completed. Please request re-verification.',
    next_action: 'REQUEST_REVERIFICATION'
  },
  PRICE_MISSING: {
    http: 422,
    vi: 'Chưa có giá niêm yết cho ít nhất một đêm trong kỳ lưu trú nên chưa thể xuất tổng giá.',
    en: 'Nightly pricing is missing for at least one selected night; complete stay total cannot be issued.',
    next_action: 'CHOOSE_PRICED_DATES'
  },
  CAPACITY_EXCEEDED: {
    http: 422,
    vi: 'Thành phần đoàn khách vượt giới hạn sức chứa của hạng phòng (kiểm tra cả trần người lớn, trần trẻ em và tổng số khách).',
    en: 'Guest party exceeds verified room capacity limits (checked against max adults, max children, and max total guests).',
    next_action: 'ADJUST_PARTY_SIZE'
  },
  INVALID_DATE_RANGE: {
    http: 422,
    vi: 'Kỳ ngày lưu trú không hợp lệ (ngày trả phải sau ngày nhận ít nhất 1 đêm, tối đa 14 đêm và ngày nhận không thuộc quá khứ).',
    en: 'Invalid stay date range (check-out must be 1–14 nights after check-in, and check-in cannot be in the past).',
    next_action: 'FIX_SEARCH_DATES'
  },
  OUTSIDE_OPERATING_HOURS: {
    http: 422,
    vi: 'Đã ngoài khung giờ nhận yêu cầu thủ công hoặc quá giờ đón đêm cho lượt nhận phòng cùng đêm.',
    en: 'Manual confirmation desk or night reception is closed for same-night check-in at this hour.',
    next_action: 'FILTER_INSTANT_OR_CHANGE_DATE'
  },
  OUTSIDE_PILOT_CLUSTER: {
    http: 422,
    vi: 'Địa danh tra cứu nằm ngoài 2 cụm mở bán thí điểm (Đô thị Hà Giang & Xã Đồng Văn). Hệ thống không trộn cơ sở cụm khác khi chưa được chọn.',
    en: 'Queried destination lies outside the initial two pilot clusters (Ha Giang Urban & Dong Van Commune).',
    next_action: 'SELECT_PILOT_CLUSTER'
  },
  IDEMPOTENCY_PAYLOAD_MISMATCH: {
    http: 422,
    vi: 'Idempotency-Key này đã được sử dụng cho một nội dung yêu cầu hoặc tài nguyên đích khác.',
    en: 'This Idempotency-Key was already used with a different request payload or target resource.',
    next_action: 'GENERATE_NEW_IDEMPOTENCY_KEY'
  },
  GUEST_CONSENT_REQUIRED: {
    http: 422,
    vi: 'Bắt buộc có xác nhận đồng ý của khách trước khi thực hiện chuyển cơ sở lưu trú hoặc xử lý dữ liệu.',
    en: 'Explicit guest consent is required before relocating a booking or processing request data.',
    next_action: 'RECORD_GUEST_CONSENT'
  },
  INVALID_REQUEST: {
    http: 400,
    vi: 'Dữ liệu đầu vào hoặc định dạng Idempotency-Key (UUIDv4) / X-Guest-Session-Id không hợp lệ.',
    en: 'Malformed request parameters, UUIDv4 Idempotency-Key, or X-Guest-Session-Id.',
    next_action: 'FIX_REQUEST_FORMAT'
  },
  UNAUTHORIZED: {
    http: 401,
    vi: 'Thiếu thông tin xác thực hoặc mã truy cập khách đã hết hạn / bị thu hồi.',
    en: 'Missing credentials or guest access token is expired, invalid, or revoked.',
    next_action: 'AUTHENTICATE'
  },
  FORBIDDEN_CROSS_TENANT: {
    http: 403,
    vi: 'Tài khoản hoặc mã truy cập không có quyền đọc/ghi dữ liệu của cơ sở hoặc đơn đặt phòng khác.',
    en: 'Cross-tenant access denied: you cannot access another property or guest resource.',
    next_action: 'SIGN_IN_WITH_AUTHORIZED_TENANT'
  },
  FORBIDDEN_ROLE: {
    http: 403,
    vi: 'Vai trò hoặc phạm vi quyền (scope) hiện tại không được phép thực hiện thao tác này.',
    en: 'Your current role or token scope does not permit this operation.',
    next_action: 'AUTHENTICATE_WITH_PROPER_SCOPE'
  },
  SELLING_MODE_CONFLICT: {
    http: 409,
    vi: 'Cấu hình này làm một hạng phòng hoặc căn vật lý bị bán từ hai nguồn (quỹ phân bổ và sổ giữ tay). Hệ thống đã chặn thay đổi.',
    en: 'This configuration would sell a room type or physical unit from two sources (allocated pool and manual ledger). The change was blocked.',
    next_action: 'FIX_ROOM_TYPE_CONFIGURATION'
  },
  ROOM_TYPE_NOT_IN_PROPERTY: {
    http: 422,
    vi: 'Hạng phòng không thuộc cơ sở đang chọn. Không có dữ liệu nào được ghi.',
    en: 'The room type does not belong to the selected property. Nothing was written.',
    next_action: 'SELECT_MATCHING_PROPERTY_AND_ROOM_TYPE'
  },
  NOT_FOUND: {
    http: 404,
    vi: 'Không tìm thấy tài nguyên được yêu cầu.',
    en: 'Requested resource was not found.',
    next_action: 'CHECK_IDENTIFIER'
  }
};

export class DomainError extends Error {
  constructor(code, details = {}) {
    const entry = ERROR_CATALOG[code] || {
      http: 500,
      vi: 'Lỗi hệ thống nội bộ.',
      en: 'Internal server error.',
      next_action: 'RETRY_LATER'
    };
    super(`${code}: ${entry.en}`);
    this.name = 'DomainError';
    this.code = code;
    this.httpStatus = details.httpStatus || entry.http;
    this.message_vi = details.message_vi || entry.vi;
    this.message_en = details.message_en || entry.en;
    this.next_action = details.next_action || entry.next_action;
    this.details = details;
  }

  toJSON(locale = 'vi') {
    const out = {
      error: {
        code: this.code,
        message: locale === 'en' ? this.message_en : this.message_vi,
        message_vi: this.message_vi,
        message_en: this.message_en,
        next_action: this.next_action
      }
    };
    if (this.details.missing_dates) out.error.missing_dates = this.details.missing_dates;
    if (this.details.unavailable_dates) out.error.unavailable_dates = this.details.unavailable_dates;
    if (this.details.existing_booking_code) out.error.existing_booking_code = this.details.existing_booking_code;
    if (this.details.active_quote_version) out.error.active_quote_version = this.details.active_quote_version;
    if (this.details.capacity_limits) out.error.capacity_limits = this.details.capacity_limits;
    if (this.details.admin_note_vi) {
      out.error.admin_note_vi = this.details.admin_note_vi;
      out.error.admin_note_en = this.details.admin_note_en;
    }
    return out;
  }
}

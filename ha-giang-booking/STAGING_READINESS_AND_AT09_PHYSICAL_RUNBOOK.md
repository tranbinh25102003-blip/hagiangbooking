# Kế Hoạch Môi Trường Thử Riêng (Staging Readiness) & Phiếu Kiểm Thử Thiết Bị Vật Lý AT-09 — Hà Giang Booking v3.0

**Phiên bản tài liệu:** `v3.0.1-02a1` · **Trạng thái hiệu lực:** **CHỈ DÙNG ĐỂ CHUẨN BỊ KỸ THUẬT BẰNG DỮ LIỆU GIẢ — CHƯA ĐƯỢC PHÉP TRIỂN KHAI STAGING THỰC ĐỊA HOẶC MỞ BÁN KHI CHƯA CÓ QUYẾT ĐỊNH RIÊNG CỦA CHỦ DỰ ÁN.**

> [!WARNING]
> **Ranh giới bắt buộc trước khi kích hoạt Staging:**
> - Tuyệt đối không kết nối tên miền thương mại thật, không mời đối tác ngoài thực địa, không nạp dữ liệu cá nhân (SĐT/email/CCCD) của khách thật và không mở cổng thu tiền trước khi Chủ dự án ký duyệt đủ 4 quyết định tại Mục 3 dưới đây.
> - Giá trị cốt lõi của cụm Đồng Văn là **khách vẫn tìm đến đúng căn phòng vật lý đã được khoanh giữ dù mất sạch cả 4G lẫn sóng thoại trên đèo**: mọi thông tin bãi đỗ xe, cổng vào, số mét đi bộ, bậc đá, đèn cổng phụ sau `20:30` và điểm hẹn có điện thoại cố định/Wi-Fi dự phòng trên Phiếu đến nơi bắt buộc do chính chủ cơ sở và nhân sự thực địa ký xác nhận từng nơi trước khi dùng thật.

---

## 1. Thiết Kế Môi Trường Thử Riêng (Isolated Staging Topology — Dữ Liệu Giả)

| Thành phần hạ tầng | Cấu hình cô lập bắt buộc trên môi trường Staging khi được phép mở | Cơ chế khóa an toàn kỹ thuật |
|---|---|---|
| **Cơ sở dữ liệu** | `PostgreSQL 16.x` riêng biệt (`hgb_staging_mock`), đặt `TimeZone = 'Asia/Ho_Chi_Minh'`, bật sao lưu định kỳ hàng ngày sang kho lưu trữ cô lập. | Tách hoàn toàn khỏi máy phát triển và dữ liệu thật; giữ ràng buộc `CHECK (prepay_vnd = 0)` và trigger bất biến `trg_booking_events_immutable`. |
| **Hộp thư Outbox & Thông báo** | Khóa cứng ở hộp thư thu giữ nội bộ (`MockSmtpSink` / Mailpit nội bộ với miền `@sandbox.local`), không định tuyến SMTP ra Internet công cộng. | Ràng buộc `CHECK (sandbox_sink_locked = true)` trên bảng `outbox_messages` + kiểm tra hậu tố `@sandbox.local` ở Worker. |
| **Truy cập mạng & Giao thức** | Phục vụ qua `HTTPS` nội bộ (để hệ điều hành iOS Safari và Android Chrome cho phép đăng ký Service Worker `sw.js`), đặt sau lớp xác thực Basic Auth / VPN dành riêng cho nhóm QA. | Gắn thẻ `noindex, nofollow` và băng cảnh báo `[STAGING MOCK DATA — KHÔNG PHẢI ĐƠN ĐẶT PHÒNG THẬT]` trên mọi màn hình và tệp `.html` tải xuống. |
| **Quyền tự chi đổi chỗ sự cố** | Tham số hạn mức tự duyệt của `SHIFT_LEAD` tiếp tục khóa ở **`0 ₫`**. | Mọi ca `OVERBOOKING_RELOCATION` có `cost_bearer = 'PLATFORM_RESERVE_PENDING_APPROVAL'` và `price_diff_vnd > 0` tự động dừng ở `AWAITING_OWNER_CAP_APPROVAL`. |

### Bảng tài khoản giả phân quyền theo vai trò dùng cho diễn tập Staging

*(Chỉ lưu mã băm `SHA-256` trong bảng `users.api_key_sha256`; tuyệt đối không dùng mật khẩu thật của nhân sự).*

| Mã vai trò | Định danh tài khoản giả (`username`) | Phạm vi cơ sở (`property_memberships`) | Quyền được phép kiểm thử | Quyền bị chặn (`403`) bắt buộc kiểm chứng |
|---|---|---|---|---|
| `OPS_AGENT` | `ops_agent` | Toàn sàn (2 cụm mẫu) | Xem hàng đợi SLA, xác minh giữ căn với chủ nhà, phát hành `Quote`, đề xuất đổi lịch (`PROPOSE_AMEND`). | Cấm bấm `accept` báo giá hoặc đổi lịch thay khách; cấm duyệt chi đổi chỗ; cấm sửa bảng kê tài chính. |
| `SHIFT_LEAD` | `shift_lead` | Toàn sàn (2 cụm mẫu) | Toàn bộ quyền `OPS_AGENT` + lập hồ sơ sự cố `OVERBOOKING_RELOCATION` (khi đã ghi nhận `guest_consent_recorded = true`). | Tự chi vượt trần `0 ₫` bị khóa ở `AWAITING_OWNER_CAP_APPROVAL`. |
| `FINANCE_ADMIN` *(2 người độc lập)* | `finance_admin_1`, `finance_admin_2` | Toàn sàn (2 cụm mẫu) | Sinh bảng kê tuần ISO, ghi nhận thực thu, đối soát lệch sổ; người thứ 2 xác minh độc lập tài khoản ngân hàng đối tác (`chk_independent_verifier`). | Người tạo yêu cầu đổi STK không thể tự duyệt (`verified_by <> requested_by`). |
| `PARTNER_OWNER` | `hg_owner` (`MOCK-HG-01`), `dv_owner` (`MOCK-DV-02`) | Cô lập đúng 1 cơ sở của mình | Sửa lịch phân bổ / giá / giữ căn vật lý, xem đơn và xem bảng kê hoa hồng của cơ sở mình. | Đọc/ghi đơn, lịch hoặc bảng kê của cơ sở kia bị chặn `403 FORBIDDEN_CROSS_TENANT`. |
| `PARTNER_RECEPTION` | `hg_reception`, `dv_reception` | Cô lập đúng 1 cơ sở của mình | Mở/đóng bán lịch ngày, giữ căn vật lý, phát hành `Quote`, đối chiếu mã `HGB-*` đón khách. | Xem bảng kê tài chính hoặc tự sửa giá niêm yết bị chặn `403 FORBIDDEN_ROLE`. |
| `PARTNER_FINANCE` | `hg_finance` | Cô lập `MOCK-HG-01` | Đọc và đối chiếu bảng kê hoa hồng tuần ISO của `MOCK-HG-01`. | Không sửa lịch tồn phòng lễ tân; không đọc dữ liệu `MOCK-DV-02` (`403`). |

---

## 2. Hướng Dẫn Sao Lưu, Phục Hồi & Kiểm Chứng Sau Phục Hồi (Bao Gồm Sổ Tay Đồng Văn)

Khi diễn tập khôi phục thảm họa trên môi trường thử, QA thực hiện đúng trình tự 4 bước sau:

1. **Xuất bản sao lưu logic kèm mã băm `SHA-256`:** Chạy `npm run db:restore-verify` (hoặc gọi `backupAndRestoreToSeparateSandboxDb` sang DB đích độc lập `hgb_restore_verify`).
2. **Kiểm tra toàn vẹn cấu trúc và khóa an toàn sau phục hồi:**
   - Xác nhận `0` dòng `outbox_messages` vi phạm `sandbox_sink_locked = true` và thử chèn dòng `sandbox_sink_locked = false` phải bị PostgreSQL từ chối bằng mã `23514`.
   - Xác nhận trigger `trg_booking_events_immutable` chặn lệnh `UPDATE / DELETE` trên `booking_events`.
3. **Đối chiếu `0` dòng sai lệch trên cả hai sổ tồn phòng:**
   - Sổ phân bổ Hà Giang (`inventory_days` của `MOCK-HG-01`): khớp tổng `allocated_units / held_units / confirmed_units`.
   - Sổ phân bổ Đồng Văn (`inventory_days` của `MOCK-DV-02`): bắt buộc giữ nguyên **`0 / 0 / 0`**.
   - Sổ cam kết căn vật lý Đồng Văn (`manual_unit_commitments`): đối chiếu từng dòng `(property_code, unit_code, stay_date, state, hold_id, booking_id, hold_expires_at_ict)` ở cả 3 trạng thái `CONFIRMED`, `HELD`, `RELEASED` → **`manual_ledger_diff_row_count = 0`**.
4. **Thực thi 4 phép thử hành vi qua API trực tiếp trên DB vừa phục hồi:**
   - Giữ chồng lên đêm đang `CONFIRMED` của `DV02-FAM-01` → phải trả `409 HOLD_CONFLICT`.
   - Giữ mới trên đêm đã `RELEASED` của `DV02-FAM-01` → phải trả `201 Created`.
   - Khách bấm chấp thuận `Hold` đang `ACTIVE` còn hạn → phải trả `201 CONFIRMED` và mở được Phiếu đến nơi.
   - Đợi `Hold` đang `ACTIVE` hết hạn rồi gọi `accept` + Worker Sweeper → trả `410 QUOTE_EXPIRED` và chỉ ghi đúng `1` sự kiện giải phóng duy nhất.

---

## 3. Bốn Cổng Quyết Định Của Chủ Dự Án Trước Khi Mở Staging Thực Địa & Mở Bán

| Hạng mục quyết định | Đầu mối cung cấp hồ sơ | Đầu ra bắt buộc phải ký duyệt trước khi mở khóa |
|---|---|---|
| **1. Ca trực & Đón khách thực tế tại hai cụm** | Chủ từng cơ sở lưu trú + Phụ trách nguồn cung 2 cụm | Biên bản xác minh thực địa tách riêng từng cơ sở (ghi rõ ngày khảo sát, người trực chính, người thay ca, giờ cắt nhận khách muộn, tọa độ bãi đỗ xe theo cỡ xe, tọa độ cổng, số mét đi bộ, số bậc đá và điểm có điện thoại cố định/Wi-Fi khi mất cả 4G lẫn thoại). |
| **2. Dòng tiền `PROPERTY_COLLECT`, Thuế & Pháp lý** | Kế toán trưởng + Tư vấn pháp lý | Văn bản chốt quy tắc mô hình thu tại cơ sở, tỷ lệ hoa hồng thương mại chính thức (thay tỷ lệ mẫu `12%`), thời điểm ghi nhận doanh thu phí (theo ngày trả phòng `completed_at` hay quy tắc kế toán chốt), quy trình xuất hóa đơn và nghĩa vụ pháp lý hiện hành. |
| **3. Quỹ & Trần chi phí đổi chỗ sự cố** | Chủ dự án + Kế toán trưởng | Quy chế hạn mức bù chênh lệch tối đa mỗi vụ, tổng ngân sách dự phòng cả kỳ, người có thẩm quyền duyệt vượt trần, quy tắc hạch toán bên chịu phí (`PARTNER_FAULT` vs quỹ sàn) và mẫu lưu bằng chứng khách đồng ý nơi ở mới. |
| **4. Tên miền, Hợp đồng đối tác & Lệnh mở `AT-09` vật lý** | Chủ dự án + Trưởng QA | Giấy xác nhận quyền kiểm soát tên miền chính thức, bộ hợp đồng đối tác ký thật (thay toàn bộ hồ sơ `[GIẢ LẬP / MOCK]`), và lệnh cho phép QA chạy kịch bản `AT-09` dưới đây trên thiết bị di động vật lý tại Staging được cấp phép. |

---

## 4. Phiếu Kịch Bản Kiểm Thử Thiết Bị Di Động Vật Lý `AT-09` (Chỉ Chạy Sau Khi Được Phép)

*(Phân biệt minh bạch: kết quả trong Gói 02A.1 hiện tại là Chrome Headless giả lập khung nhìn di động kết nối API thật; bảng dưới đây là biểu mẫu nghiệm thu bắt buộc trên **điện thoại iPhone và Android vật lý** trước khi mở bán).*

### Thông tin phiên đo (QA điền trực tiếp khi được phép chạy Staging)
- **Thiết bị 1 (iOS):** Dòng máy iPhone: `..........` · Phiên bản iOS & Safari: `..........` · Ngôn ngữ máy (`VI`/`EN`): `......` · Giờ ICT bắt đầu: `..........`
- **Thiết bị 2 (Android):** Dòng máy Android: `..........` · Phiên bản Android & Chrome: `..........` · Ngôn ngữ máy (`VI`/`EN`): `......` · Giờ ICT bắt đầu: `..........`

### Các bước thực hiện và tiêu chí nghiệm thu trên cả hai máy vật lý

| Bước | Thao tác thực hiện trên điện thoại thật | Kỳ vọng bắt buộc quan sát thấy | Kết quả iOS (`PASS/FAIL` + Mã đơn) | Kết quả Android (`PASS/FAIL` + Mã đơn) |
|---|---|---|---|---|
| **B1 · Kiểm `REQ-*` chưa có phiếu** | Gửi yêu cầu đặt homestay Đồng Văn mẫu, mở Màn hình 2 khi chủ nhà chưa phát hành/khách chưa duyệt báo giá. | Chỉ hiện biên nhận `REQ-* (AWAITING_HOST)` và giờ hẹn phản hồi; **ẩn tuyệt đối** số tiền phải trả tại quầy, tọa độ cổng và chỉ dẫn mở cổng đêm. | `[ ]` Mã `REQ-......` | `[ ]` Mã `REQ-......` |
| **B2 · Duyệt đơn & Lưu phiếu khi có sóng** | Hoàn tất đơn xác nhận `HGB-*` cho cả khách sạn Hà Giang (`BB`) và homestay Đồng Văn (`Quote v2`). Đợi huy hiệu `SW READY`, đồng thời bấm nút **"Tải tệp Phiếu độc lập (.html)"** lưu về máy. | Phiếu hiển thị đúng mã `HGB-*`, `Quote v{n} · Rev {r}`, tổng VND nguyên, ghim bãi đỗ + cổng riêng; tệp `HGB-*-offline-pass.html` nằm trong ứng dụng Tệp (iOS Files) / Tệp đã tải xuống (Android Downloads). | `[ ]` Mã `HGB-......` | `[ ]` Mã `HGB-......` |
| **B3 · Mất sóng hoàn toàn & Đóng hẳn trình duyệt** | Bật **Chế độ máy bay (Airplane Mode)**, kiểm tra chắc chắn **Wi-Fi = OFF** và **4G/5G = OFF**. Vuốt đóng hẳn tiến trình Safari / Chrome khỏi trình đa nhiệm (force-quit app), đợi 10 giây rồi mở lại trang Phiếu đã lưu. | Trang tải lên không lỗi mạng; khớp chính xác mã `HGB-*`, phiên bản `Quote · Rev`, tổng VND, sơ đồ từ bãi đỗ vào cổng, đầu mối bảo vệ trực đêm 24/7 (cụm Hà Giang) và hướng dẫn đi bộ `85m` + điểm điện thoại cố định/Wi-Fi dự phòng khi mất cả sóng thoại (cụm Đồng Văn). | `[ ]` Quan sát: `......` | `[ ]` Quan sát: `......` |
| **B4 · Mở riêng tệp `.html` độc lập tải xuống** | Vẫn giữ Chế độ máy bay + tắt Wi-Fi, mở ứng dụng **Files (iOS)** / **Files by Google (Android)** và chạm mở trực tiếp tệp `HGB-*-offline-pass.html`. | Tệp tự mở đầy đủ phông chữ, bảng màu, sơ đồ SVG, mã đơn, tổng VND và chỉ dẫn chặng cuối mà không cần bất kỳ kết nối mạng hay Service Worker nào. | `[ ]` Quan sát: `......` | `[ ]` Quan sát: `......` |
| **B5 · Xóa phiếu trên thiết bị & Xác minh phạm vi xóa** | Mở lại trình duyệt, bấm nút **"Xóa phiếu đã lưu trên thiết bị này"**, đóng và mở lại tab trình duyệt. Sau đó kiểm tra ứng dụng Tệp của điện thoại. | **Trong trình duyệt:** `localStorage` và `sessionStorage` sạch 100%, Màn hình 2 trở về trạng thái trống (`Chưa có yêu cầu hoặc đơn xác nhận`).<br>**Phạm vi bản tải xuống:** Trình duyệt web theo chuẩn bảo mật hệ điều hành **không tự xóa tệp trong thư mục Downloads/Files của máy** — giao diện và hướng dẫn phải nhắc rõ khách xóa thủ công tệp `HGB-*-offline-pass.html` trong ứng dụng Tệp nếu dùng điện thoại mượn. | `[ ]` Đã xác minh xóa browser + xóa tệp Files | `[ ]` Đã xác minh xóa browser + xóa tệp Downloads |

- **Ghi nhận lỗi mở (nếu có):** Mã lỗi · Thiết bị/OS · Bước tái hiện · Người chịu trách nhiệm sửa · Hạn đóng trước mở bán.
- **Ranh giới pha mở rộng (`AT-12`):** Cổng thanh toán thu cọc trực tuyến, kết nối PMS hai chiều và Channel Manager tiếp tục giữ trạng thái **`DEFERRED`** cho đợt nghiệm thu mở rộng sản phẩm riêng.

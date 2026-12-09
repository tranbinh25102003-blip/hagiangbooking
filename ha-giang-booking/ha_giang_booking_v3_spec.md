# Gói Đặc Tả Triển Khai Hà Giang Booking v3.0 — Cụm Đô Thị Hà Giang & Đồng Văn

**Phiên bản:** `v3.0-SPEC-02A` (Chốt nguồn triển khai Gói 02A từ RC2) · **Ngày cập nhật:** `07/12/2026 (Asia/Ho_Chi_Minh)`  
**Trạng thái cổng kiểm soát:** **ĐÃ DUYỆT KỸ THUẬT CHO GÓI 02A (SANDBOX REPO, POSTGRESQL 16, API, WORKER, SMTP SINK & KIỂM THỬ TÍCH HỢP) — DỪNG TRƯỚC CỔNG VẬN HÀNH THẬT**  
**Bộ tệp đóng gói đi kèm (đường dẫn tương đối di động):** [README.md](./README.md) · [MASTER.md](./MASTER.md) · [tokens.css](./tokens.css) · [landing_page_ha_giang_booking.html](./landing_page_ha_giang_booking.html) · [mobile_screens_vi_en.html](./mobile_screens_vi_en.html) · [shared/hgb-rc2-store.js](./shared/hgb-rc2-store.js) · [sw.js](./sw.js) · [qa_rc2_report.md](./qa_rc2_report.md)

> [!IMPORTANT]
> **Phân ranh thẩm quyền trong RC2:** Việc duyệt Gói RC2 chỉ xác nhận kiến trúc kỹ thuật và nguyên mẫu giao diện để mở **Gói 02A** (dựng repo sandbox, migration PostgreSQL, seed hai cơ sở mẫu, worker/email giả và chạy kiểm thử tích hợp). Các thông số giờ trực vận hành thật, trần quỹ bù chênh lệch đổi chỗ, tên miền thương mại, phân loại thủ tục TMĐT và mở bán nhận tiền thật thuộc **Bảng Chờ Chủ Dự Án Phê Duyệt Riêng** ở Phụ lục A.

---

## Nhật Ký Thay Đổi Từ RC1 Sang RC2 (Changelog Đối Chiếu Biên Bản Kiểm Tra)

| Mã phát hiện RC1 | Tóm tắt nguyên nhân gốc trong RC1 | Nội dung sửa triệt để trong RC2 | Vị trí trong RC2 |
|---|---|---|---|
| **B01 · Giữ thủ công** | Cơ sở giữ tay (`allocated_units = 0`) không tăng `held_units`, nhưng bước `accept` dùng chung lại trừ `held_units` và cộng `confirmed_units`, gây vi phạm `CHECK` âm tồn hoặc vượt phân bổ. | Tách dứt điểm hai sổ giữ chỗ theo `hold_source`: (1) `SYSTEM_ALLOCATION` dùng bộ đếm `inventory_days` (`allocated/held/confirmed`); (2) `MANUAL_HOST_COMMITMENT` giữ nguyên bộ đếm phân bổ bằng `0`, ghi vào bảng `physical_rooms` + `manual_unit_commitments` có `UNIQUE INDEX (physical_room_id, stay_date) WHERE state IN ('HELD', 'CONFIRMED')`. Chuyển `HELD → CONFIRMED` bảo toàn khóa căn vật lý và giải phóng đúng 1 lần. | Mục 5.2, 6.2, 9.4 |
| **B02 · Hạn giữ khi chờ khóa** | Dùng `NOW()` (thời điểm `BEGIN` giao dịch) để kiểm `expires_at`, làm giao dịch bắt đầu trước `17:00:00` nhưng chờ khóa tới `17:00:01` vẫn được chấp nhận sai. | Quy định bắt buộc: Khóa xong toàn bộ dòng mục tiêu (`FOR UPDATE`) mới đọc một mốc thực `v_decision_ts := clock_timestamp()` của PostgreSQL 16; so sánh nghiêm ngặt `v_decision_ts < LEAST(quote.expires_at, hold.expires_at)`. Đúng bằng mốc hết hạn (`>=`) phải từ chối `410 QUOTE_EXPIRED`. Bổ sung ca kiểm thử 2 kết nối cố ý giữ khóa qua mốc hết hạn. | Mục 6.2, 8.1, 9.5, AT-04 |
| **B03 · Quyền & Gửi lại** | `idempotency_key` chỉ gắn trên `booking_requests`, thiếu bảng hợp đồng cho `accept`/`amend`; `guest_access_tokens` thiếu scope đồng ý báo giá; ví dụ khóa không phải UUIDv4 hợp lệ. | Thêm bảng `idempotency_records` khóa theo `(actor_fingerprint, operation_code, resource_scope, idempotency_key UUID)`. Kiểm quyền trước khi phát lại kết quả; khác SHA-256 payload trả `422 IDEMPOTENCY_PAYLOAD_MISMATCH`; hai UUID khác nhau trên cùng yêu cầu bị chặn bởi khóa dòng + `UNIQUE(booking_request_id)` trả `409 REQUEST_ALREADY_CONFIRMED`. Bổ sung đầy đủ scope token khách và tách quyền đề xuất đổi (`PROPOSE`) khỏi quyền khách chấp thuận (`ACCEPT`). | Mục 5.2, 5.4, 8.1–8.3 |
| **B04 · Đặt ngay** | `selling_mode` đặt ở cấp cơ sở thay vì hạng phòng; giao dịch đặt ngay chưa tạo đủ `booking_requests` + `quotes` trước `bookings`; câu lệnh `UPDATE inventory_days` thiếu `WHERE` giới hạn hạng và ngày. | Đưa `selling_mode` chuẩn về `room_types` kết hợp điều kiện từng đêm trên `inventory_days`. Viết đầy đủ pseudocode SQL một giao dịch cho `POST /bookings/instant`: khóa đúng `room_type_id` & `[check_in, check_out)`, kiểm đủ số dòng đêm, tính lại giá, ghi `booking_requests` → `quotes` → `inventory_days` → `bookings` → `booking_events` → `outbox_messages`, giữ nguyên các đêm/hạng phòng bên cạnh. | Mục 5.2, 8.2, 9.1 |
| **B05 · Báo giá v2 & Đổi lịch** | Ví dụ `Quote v2` dùng 3 người lớn vượt sức chứa phòng mẫu (`2 NL + 1 TE`); chưa khóa đêm mới trước khi thay `v1`; dùng lẫn `QUOTE_SUPERSEDED` và `VERSION_CONFLICT`. | Chuẩn hóa `Quote v2` hợp lệ trong sức chứa (`2 NL` ở `v1 = 1.800.000 ₫` → thêm 1 trẻ 7 tuổi `+100.000 ₫` & nhận phòng sớm `+150.000 ₫` thành `v2 = 2.050.000 ₫`); đưa `3 người lớn` và `2 NL + 2 TE` thành ca từ chối `422 CAPACITY_EXCEEDED`. Khóa tồn đêm mới trước khi `SUPERSEDED` bản cũ; đồng nhất mã lỗi `QUOTE_SUPERSEDED (409)`, `PRICING_VERSION_CONFLICT (409)` và `QUOTE_EXPIRED (410)`. | Mục 6.2, 8.3, 9.3 |
| **F01 · Hoa hồng & No-show** | Trộn hai ví dụ `1.900.000 ₫` có căn cứ tính phí khác nhau; lệch đơn giá ăn tối trẻ em giữa dòng 66 (`80k`) và dòng 67 (`100k`). | Thống nhất suất ăn tối trẻ em tùy chọn = `100.000 ₫`. Tách 2 mã fixture kế toán riêng: `FIN-FIX-01` (`1.8M + 100k` phụ thu bắt buộc → hoa hồng 12% = `228.000 ₫`, thu `200k` còn `28.000 ₫`) và `FIN-FIX-02` (`1.8M + 100k` ăn tối tùy chọn loại trừ → hoa hồng 12% = `216.000 ₫`, thu `200k` còn `16.000 ₫`), cộng 3 ca `No-show` thực thu `0 ₫` / `400.000 ₫` / `800.000 ₫`. | Mục 2.2, 5.2, 10.1 (AT-10) |
| **Mục 4 · Ca trực, Sóng & Quỹ sự cố** | Ghi `06:59 ICT` trả lời *"sáng mai"*; gọi `12–25 triệu ₫` là quỹ đã duyệt; giả định mất 4G vẫn luôn gọi được GSM. | Chuẩn hóa bảng giờ hẹn theo từng khung (`00:00–06:59` hẹn `08:30 cùng ngày`, `21:15–23:59` khóa cùng đêm & hẹn `08:30 ngày kế`). Bổ sung quy trình đón khách khi mất cả dữ liệu 4G lẫn sóng thoại. Chuyển trần bù chênh lệch, ca trực thật, tên miền, pháp lý sang Phụ lục A chờ Chủ dự án duyệt. | Mục 4.2, 4.3, 9.2, Phụ lục A |
| **U01–U06 · Hai nguyên mẫu HTML** | Lệch mã đơn giữa 2 màn; giá không đổi khi bỏ trẻ 7 tuổi; lọt nhóm 2+2; ngoài ca vẫn tạo `REQ`; mất mạng thật tải lại lỗi; phụ thuộc CDN và đường dẫn máy tác giả; tràn 376px ở khung 360px. | Nối Landing ↔ Mobile bằng `shared/hgb-rc2-store.js`, đóng gói `tokens.css` cục bộ không CDN, bổ sung Service Worker `sw.js` + tải tệp `.html` phiếu độc lập cho tắt mạng thật, hoàn tất 100% EN, vùng chạm `>= 44×44px` và `scrollWidth <= 360px` ở mọi trạng thái. | Mục 7, [qa_rc2_report.md](./qa_rc2_report.md) |

---

## 1. Phạm vi Địa bàn, Pháp lý Hiện hành và Sổ Quyết Định Trọng Yếu

### 1.1. Quy ước địa danh du lịch và đơn vị hành chính hiện hành (07/12/2026)

Theo **Nghị quyết 202/2025/QH15** và **Nghị quyết 1684/NQ-UBTVQH15**, địa giới hành chính cấp tỉnh và cấp xã tại khu vực dự án thuộc **tỉnh Tuyên Quang**. Hệ thống tách rõ **Nhãn điểm đến tìm kiếm** (`Hà Giang / Ha Giang`, `Đồng Văn / Dong Van`) và **Địa chỉ hành chính pháp lý**:

| Cụm vận hành Pilot | Tên điểm đến hiển thị (VI / EN) | Đơn vị hành chính hiện hành (Pháp lý) | Bí danh tìm kiếm (Aliases có/không dấu) | Quy tắc hiển thị & Chặn ngoài vùng |
|---|---|---|---|---|
| **Cụm 1: Đô thị Hà Giang** *(Đêm đầu / Đêm về)* | Khu đô thị Hà Giang / Ha Giang Urban Gate | Phường Hà Giang 1, Phường Hà Giang 2 — Tỉnh Tuyên Quang | `TP Ha Giang`, `Ha Giang City`, `Ben xe Ha Giang`, `Nguyen Trai`, `Tran Phu` | Chỉ gắn nhãn *"Đón xe đêm"* cho hạng phòng có người mở cổng sau `22:00` đã kiểm chứng. |
| **Cụm 2: Trung tâm & Bản làng Đồng Văn** *(Đêm nghỉ cao nguyên)* | Đồng Văn & phụ cận / Dong Van & Karst Villages *(thuộc Công viên địa chất toàn cầu UNESCO Cao nguyên đá Đồng Văn)* | Xã Đồng Văn — Tỉnh Tuyên Quang | `Thi tran Dong Van`, `Pho co Dong Van`, `Dong Van Old Quarter`, `Ban Co` | Phân biệt bắt buộc **Trong lõi Phố cổ Đồng Văn** (`<= 500m` đi bộ từ Chợ cổ) với **Bản làng ngoài trung tâm** (ghi rõ km, mét đi bộ, bậc đá). |
| **Ngoài phạm vi Pilot đợt 1** *(Tra cứu bí danh cảnh báo)* | Pả Vi / Mèo Vạc / Lô Lô Chải *(chưa mở bán khi chưa đủ hồ sơ thực địa)* | Xã Mèo Vạc (`Pả Vi`, `TT. Mèo Vạc` cũ) hoặc các thôn biên giới — Tỉnh Tuyên Quang | `Pa Vi`, `Meo Vac`, `Tu San` | **Không trộn cơ sở Đồng Văn vào kết quả Pả Vi/Mèo Vạc.** Trả trạng thái `OUTSIDE_PILOT_CLUSTER` giải thích đơn vị hành chính mới và chỉ chuyển sang xem Đồng Văn khi khách chủ động bấm chọn. |

### 1.2. Sổ quyết định kiến trúc, vận hành và thương mại (`DEC-01` → `DEC-12`)

| Mã | Quyết định thiết kế chốt cho RC2 | Nguồn tham chiếu | Giả định địa phương cần kiểm chứng | Người duyệt | Phép thử kiểm chứng (Đạt/Trượt) | Chi phí / Hệ quả nếu chọn sai |
|---|---|---|---|---|---|---|
| **DEC-01** | **Tách 2 chế độ bán ở cấp `room_type` theo quyền giữ phòng thực tế:** `INSTANT_CONFIRM` dùng bộ đếm quỹ phân bổ riêng; `REQUEST_TO_BOOK` dùng bảng cam kết căn vật lý thủ công (`manual_unit_commitments`), không đụng bộ đếm phân bổ khi `allocated_units = 0`. | Booking.com XML Availability; Airbnb Instant Book & iCal (trễ 3h); Mục 2 & 5 v3.0. | Khách sạn Hà Giang tách được 2–3 phòng/đêm cho hạng tiêu chuẩn; chủ homestay Đồng Văn giữ sổ theo căn vật lý trong ca trực. | Chủ dự án + Quản lý nguồn cung + Trưởng kỹ thuật | Test PostgreSQL: 1 giữ tay ở `allocated=0` nhận thành công; 2 giữ tay chồng 1 đêm trên cùng căn vật lý chỉ 1 bên thắng (`409 HOLD_CONFLICT`). | Dùng chung công thức đếm làm lỗi âm tồn hàng loạt ở homestay hoặc bán trùng đêm cao điểm tốn **300.000–800.000 ₫/vụ** bù chỗ ở (mất trắng biên của 6–15 lượt ở). |
| **DEC-02** | **Dùng chung tồn phòng vật lý giữa các gói giá (`RO`, `BB`) của cùng `room_type × stay_date`:** Giá và điều kiện hủy lưu ở `rate_plans` / `rate_days`. | Booking.com Connectivity (`room × date` shared pool); Agoda Rate Plans; Mục 2 & 8 v3.0. | Hai gói `Chỉ phòng` và `Gồm ăn sáng` đủ bao phủ nhu cầu giai đoạn đầu tại Hà Giang & Đồng Văn. | Trưởng kỹ thuật + Quản lý nguồn cung | Hai kết nối PostgreSQL đặt đồng thời gói `RO` và `BB` vào căn cuối (`allocated=3, confirmed=2`): đúng 1 đơn `CONFIRMED`, 1 bên nhận `409 INVENTORY_UNAVAILABLE`. | Tách tồn riêng cho từng gói giá dẫn tới bán lố gấp đôi căn phòng cuối cùng. |
| **DEC-03** | **Mô hình thu tiền diễn tập Pilot là `PROPERTY_COLLECT` (Khách trả VND tại cơ sở, sàn đối soát hoa hồng tuần):** Tách bạch phụ thu bắt buộc tính hoa hồng (`FIN-FIX-01`) khỏi dịch vụ ăn uống tùy chọn loại trừ (`FIN-FIX-02`). | Booking.com How We Work; Agoda Property Collect; NĐ 117/2025/NĐ-CP; Điều 11 NĐ 68/2026/NĐ-CP; NĐ 254/2026/NĐ-CP. | Khách trả tiền mặt VND/VietQR tại quầy thuận tiện; đối tác chốt công nợ thứ Hai và thanh toán trước thứ Sáu. | Chủ dự án + Kế toán + Tư vấn pháp lý | Đối soát mẫu khớp cả `FIN-FIX-01` (`228.000 ₫`), `FIN-FIX-02` (`216.000 ₫`) và 3 trường hợp `No-show` (`0 ₫ / 48.000 ₫ / 96.000 ₫`). | Thu hộ sớm khi chưa chốt nghĩa vụ khấu trừ thuế hộ kinh doanh làm phát sinh rủi ro thuế và đội thêm **30–60 triệu ₫** tích hợp thanh toán/hoàn tiền. |
| **DEC-04** | **Xác định pháp lý loại hình nền tảng TMĐT bằng văn bản trước khi mở bán thật:** Không suy diễn việc thu tiền tại cơ sở thành miễn trừ nghĩa vụ đăng ký nền tảng trung gian. | Luật TMĐT 122/2025/QH15 (Điều 3, 11, 12, 14); Nghị định 248/2026/NĐ-CP; Luật BVQLNTD 47/VBHN-VPQH. | Pháp nhân chủ quản hoàn tất văn bản tư vấn và thủ tục đăng ký/thông báo trước Tuần 9. | Chủ dự án + Tư vấn pháp lý | Hồ sơ biên nhận thủ tục hợp lệ trước khi gỡ cờ `sandbox_rehearsal_mode`. | Mở nhận khách thật khi thiếu đăng ký bị buộc dừng tên miền và mất chi phí khảo sát/quảng bá ban đầu (**12–25 triệu ₫**). |
| **DEC-05** | **Lưu tách biệt Cụm du lịch, ĐVHC Tỉnh Tuyên Quang mới, hai ghim `pickup_pin` / `gate_pin` và phương án đón khi mất toàn bộ sóng (cả 4G lẫn GSM):** Đánh dấu rõ dữ liệu mẫu sandbox vs thực địa kiểm chứng. | NQ 202/2025/QH15; NQ 1684/NQ-UBTVQH15; UNESCO Geopark; Mục 2, 10, 11 v3.0. | Nhiều hẻm núi đá hoặc nhà trình tường dày ở Đồng Văn mất đồng thời cả 4G lẫn sóng thoại di động. | Quản lý nguồn cung + Điều hành thực địa | Người chưa biết đường bật Airplane Mode toàn phần (tắt cả Wi-Fi/4G và sóng thoại), đọc tệp phiếu ngoại tuyến để nhận diện đúng bãi đỗ, biển hiệu vật lý và điểm hẹn dự phòng. | Dựa vào giả định còn gọi điện được khi mất mạng làm khách bơ vơ lúc đêm khuya tại dốc bản, phát sinh sự cố an toàn và hủy đơn. |
| **DEC-06** | **Tính tiền VND nguyên (`INTEGER`), kiểm sức chứa nghiêm ngặt và kiểm hạn giữ bằng `clock_timestamp()` sau khi lấy khóa:** Chặn báo giá thiếu đêm (`PRICE_MISSING`) và chặn quá sức chứa (`CAPACITY_EXCEEDED`). | PostgreSQL 16 `clock_timestamp()`; Agoda Rate Plans; Airbnb Calendar Pricing; Mục 2, 8, 12 v3.0. | Chủ cơ sở hay bỏ sót giá đêm thứ Bảy/lễ; khách đoàn gia đình hay đi vượt số giường chuẩn. | Trưởng kỹ thuật + Kế toán | Test 2 kết nối giữ khóa qua mốc `17:00:00.000` trả `410 QUOTE_EXPIRED`; nhóm `2 NL + 2 TE` hoặc `3 NL` bị chặn ở phòng `2+1`; bỏ trẻ 7 tuổi giảm đúng `100.000 ₫`. | Dùng `NOW()` làm lọt báo giá hết hạn sau khi phòng đã nhả cho người khác; không chặn sức chứa gây tranh cãi gay gắt lúc nhận phòng đêm. |
| **DEC-07** | **Web di động VI/EN tự chứa token giao diện + Bản lưu ngoại tuyến thật (Service Worker Cache + Tệp `.html` tải độc lập):** Ghi nhãn minh bạch mọi nút mô phỏng trong lúc duyệt mẫu. | Mục 4, 8, 10 v3.0; Luật BVDLCN 91/2025/QH15; NĐ 356/2025/NĐ-CP; `ui-ux-pro-max`. | Khách dùng trình duyệt điện thoại đa dạng (Safari iOS, Chrome Android, trình duyệt trong Zalo/WhatsApp). | PO + Trưởng kỹ thuật + QA độc lập | Tắt mạng thật (`offline = true` trong Chromium), đóng và mở lại trang phiếu xác nhận ở `360px` & `390px`: đọc đủ mã đơn, tổng VND, mốc rẽ, phiên bản phiếu và không tràn ngang (`scrollWidth <= 360px`). | Gắn nhãn "đã lưu ngoại tuyến" khi thực chất chỉ đổi chữ banner sẽ khiến khách mất toàn bộ thông tin khi lên đèo thật. |
| **DEC-08** | **Tham số hóa lịch ca trực & mốc cắt nhận đơn cùng đêm:** Tham số mẫu kỹ thuật `07:00–22:00 ICT`, cắt yêu cầu thủ công cùng đêm lúc `21:15`, báo đến muộn trước `20:30`; tính giờ hẹn chính xác cả trước và sau nửa đêm. | Mục 5, 9, 10 v3.0; Biên bản kiểm tra RC1 Mục 4. | Lịch ca thực tế phụ thuộc số nhân sự trực tại Hà Giang & Đồng Văn được Chủ dự án chốt trước vận hành. | Chủ dự án + Trưởng ca hai cụm | Kiểm thử 5 mốc đồng hồ (`06:59`, `07:00`, `21:14`, `21:15`, `22:20`) với cả `shift_active = true/false` và ngày nhận hôm nay vs ngày mai. | Hẹn nhầm `06:59` thành "sáng mai" làm mất khách buổi sáng; cho gửi yêu cầu check-in đêm nay lúc `22:20` làm khách chờ vô vọng ngoài giờ trực. |
| **DEC-09** | **Hợp đồng `Idempotency` gắn chặt với Chủ thể + Thao tác + Tài nguyên + Băm nội dung, kiểm quyền trước khi phát lại, tách rời `Outbox` gửi email:** Mọi khóa chống lặp dùng chuẩn UUIDv4. | Booking.com Reservations API; RFC 9562 UUIDv4; Mục 8, 12 v3.0. | Khách và lễ tân hay bấm lặp khi mạng đèo rớt gói tin hoặc mở cùng đường dẫn trên 2 tab. | Trưởng kỹ thuật + QA độc lập | Cùng khóa + khác payload trả `422`; kẻ lạ gửi trùng khóa nhận `401/403` trước khi đọc cache; hai khóa khác nhau cho cùng yêu cầu chỉ sinh 1 `Booking`. | Phát lại kết quả trước khi kiểm quyền làm lộ dữ liệu đơn khách; thiếu kiểm payload làm ghi nhận sai số tiền/ngày ở. |
| **DEC-10** | **Phân quyền RBAC 9 vai trò + Tách quyền đề xuất đổi đơn (`PROPOSE`) khỏi quyền khách đồng ý (`ACCEPT`):** Khóa quyền CSKH sửa giá đã chốt hoặc ẩn đánh giá xấu; kế toán xác minh độc lập khi đổi STK đối tác. | Agoda YCS Roles; Booking.com Verified Reviews; Mục 4, 8, 9 v3.0. | Quầy lễ tân dùng chung thiết bị; nhân viên trực dễ bị áp lực tự sửa giá miệng khi khách phàn nàn. | Chủ dự án + Kế toán + Trưởng kỹ thuật | `PARTNER_RECEPTION` bị chặn `403` ở bảng kê hoa hồng; `OPS_AGENT` gọi `amendments/accept` thay khách bị chặn `403`. | Nhân viên tự xác nhận tăng giá mà không có sự đồng ý điện tử của khách dẫn tới khiếu nại pháp lý và thất thoát công nợ. |
| **DEC-11** | **Kiểm tra điều kiện kinh doanh lưu trú, khai báo tạm trú khách nước ngoài và quy chế vùng biên giới trước khi mở bán cơ sở thật:** Tách rõ nhãn `[HỒ SƠ GIẢ LẬP]` trong bản duyệt khỏi xác minh thực địa thật. | Luật Du lịch (Đ.49, 50, 53); Thông tư 87/2026/TT-BCA; VBHN 65/2026/VBHN-BQP; Mục 11 v3.0. | Các xã/thôn vùng cao có quy định khai báo tạm trú người nước ngoài và khu vực biên giới đất liền đặc thù. | Quản lý nguồn cung + Chủ cơ sở | Cơ sở chỉ chuyển sang `PUBLISHED` trên môi trường thật khi đủ 6 nhóm chứng từ đã duyệt và còn hạn. | Mở bán phòng chưa đủ điều kiện pháp lý khiến khách quốc tế bị từ chối lưu trú ban đêm. |
| **DEC-12** | **Kiến trúc Modular Monolith (`Next.js + 1 Worker + 1 PostgreSQL`), chưa nối PMS tự động và chưa dùng AI tự quyết giá/phòng:** Lộ trình Gói 02A chỉ mở sau khi Chủ dự án ký duyệt RC2. | Mục 6, 8, 9, 12 v3.0. | Quy mô thí điểm ~8 cơ sở cần kiểm soát chặt ngân sách xây dựng (`90–150 triệu ₫` minh họa) và dễ vận hành sao lưu. | Chủ dự án + Trưởng kỹ thuật | Dựng lại toàn bộ schema + seed 2 hồ sơ mẫu từ repo sạch và khôi phục bản sao lưu an toàn trong `< 30 phút`. | Đầu tư sớm vào hạ tầng phân tán phức tạp làm cạn vốn lưu động trước khi chứng minh được biên đóng góp dương. |

---

## 2. Hai Hồ Sơ Đối Tác Giả Lập Đại Diện (Mock Partner Fixtures — Sandbox Only)

> [!WARNING]
> **Phân biệt dữ liệu mẫu và thực địa:** Toàn bộ tên cơ sở, MST/ĐKHKD, số điện thoại (`0912-000-*`, `0988-000-*`, `0219-000-*`) và ngày kiểm tra dưới đây là **dữ liệu giả lập kỹ thuật (`[HỒ SƠ GIẢ LẬP / MOCK FIXTURE]`)** dùng để nghiệm thu luồng RC2 và Gói 02A. Trước khi vận hành thật, Quản lý nguồn cung phải thay bằng biên bản kiểm tra thực địa có chữ ký thật.

### 2.1. Hồ sơ 1 — `MOCK-HG-01`: Khách sạn có hạng phòng phân bổ riêng (`INSTANT_CONFIRM`)

| Nhóm hồ sơ | Dữ liệu chuẩn hóa RC2 (Khớp 100% với `shared/hgb-rc2-store.js`) | Nhãn trạng thái trong Sandbox |
|---|---|---|
| **1. Pháp lý & Đầu mối** | **Tên VI / EN:** `[GIẢ LẬP] Khách sạn Sông Lô Gate Hà Giang` / `[MOCK] Song Lo Gate Hotel Ha Giang`<br>**Pháp nhân mẫu:** Công ty TNHH Dịch vụ Lưu trú Sông Lô Gate (MST mẫu: `5100998877`)<br>**Địa chỉ hành chính:** Số 18 Đường Nguyễn Trãi, Phường Hà Giang 1, Tỉnh Tuyên Quang<br>**Đầu mối mẫu:** Lễ tân ca chính `0912-000-101` · Quản lý trực đêm dự phòng `0912-000-102` · Phụ trách khai báo tạm trú theo TT 87/2026/TT-BCA: Lễ tân ca tối. | `MOCK_SANDBOX_FIXTURE` *(Mô phỏng trạng thái đã duyệt 6 nhóm hồ sơ)* |
| **2. Hạng phòng (`RM-HG01-DLX`)** | **Tên VI / EN:** `Deluxe Twin Nhìn Sông (2 Giường Đơn)` / `Deluxe Twin River View`<br>**Chế độ bán cấp hạng phòng:** `selling_mode = INSTANT_CONFIRM` *(Lưu ý: Nếu khách sạn có hạng Suite khác không cấp phân bổ thì hạng đó đặt `REQUEST_TO_BOOK` độc lập)*<br>**Sức chứa cứng (`CHECK`):** `max_adults = 2`, `max_children = 1` (`< 12 tuổi`), `max_total_guests = 3`. Trẻ `0–5 tuổi` ngủ chung miễn phí (`0 ₫`); trẻ `6–11 tuổi` phụ thu chăn/gối phụ bắt buộc 1 lần/kỳ = **`100.000 ₫`** (`is_commissionable = true`). **Từ chối `3 người lớn` hoặc `2 người lớn + 2 trẻ` (`422 CAPACITY_EXCEEDED`).**<br>**Cấu hình vật lý:** Tầng 3–4 có thang máy (`0` bậc thang), tắm riêng khép kín, điều hòa 2 chiều sưởi ấm. | `MOCK_FIELD_CHECKED` *(Mốc mẫu: `04/12/2026`)* |
| **3. Đến nơi & Mất sóng** | **Cụm:** Đô thị Hà Giang (`CLUSTER_HA_GIANG_CITY`) — Cách Bến xe khách Hà Giang `1,8 km` (~5 phút ô tô)<br>**Ghim `pickup_pin` trùng `gate_pin`:** `22.8235, 104.9839` — Ô tô 4–29 chỗ đỗ ngay hiên sảnh.<br>**Nhận muộn & Mất toàn bộ sóng:** Lễ tân trực đến `23:30`; từ `23:30–05:00` bảo vệ trực tại quầy sảnh sáng đèn biển *"Sông Lô Gate — Số 18 Nguyễn Trãi"*, đối chiếu trực tiếp mã `HGB-*` trên màn hình điện thoại khách mà không cần khách phải gọi điện hay có 4G. | `MOCK_FIELD_CHECKED` |
| **4. Giá & Tồn 30 ngày** | **Tồn phân bổ (`inventory_days`):** Ngày thường `allocated_units = 3, confirmed_units = 1`; riêng **Thứ Sáu `2026-12-18`** có `allocated_units = 3, confirmed_units = 2, held_units = 0` (**còn đúng 1 căn cuối**); Thứ Bảy `2026-12-19` có `allocated_units = 3, confirmed_units = 1` (còn 2 căn); Chủ nhật `2026-12-20` còn 2 căn; Thứ Bảy `2026-12-26` cố ý để trống giá (`NULL`) làm dữ liệu test `PRICE_MISSING`.<br>**Hai gói giá dùng chung tồn `RM-HG01-DLX`:**<br>• `RP-HG01-RO` (*Chỉ phòng*): CN–T5 = `700.000 ₫`; T6 (`18/12`) = `800.000 ₫`; T7 (`19/12`) = `1.000.000 ₫`. Kỳ `18–20/12`: **2 NL = `1.800.000 ₫`** · **2 NL + 1 trẻ 7 tuổi = `1.900.000 ₫`**.<br>• `RP-HG01-BB` (*Gồm ăn sáng 2 người lớn*): CN–T5 = `820.000 ₫`; T6 (`18/12`) = `920.000 ₫`; T7 (`19/12`) = `1.120.000 ₫`. Kỳ `18–20/12`: **2 NL = `2.040.000 ₫`** · **2 NL + 1 trẻ 7 tuổi = `2.140.000 ₫`** *(suất sáng trẻ em tùy chọn `+50.000 ₫` trả tại quầy, không cộng trộn)*. | `MOCK_PARTNER_SIGNED` |
| **5. Thương mại & Hủy** | `PROPERTY_COLLECT` — Trả 100% tại quầy bằng VND/QR/POS. Hủy miễn phí trước `14:00 ICT` ngày trước ngày nhận (`T-24h`); hủy muộn/no-show tính phí 1 đêm đầu, chỉ thu hoa hồng `12%` trên số thực thu. | `MOCK_CONTRACT_PARAMS` |

### 2.2. Hồ sơ 2 — `MOCK-DV-02`: Homestay giữ sổ thủ công (`REQUEST_TO_BOOK`)

| Nhóm hồ sơ | Dữ liệu chuẩn hóa RC2 (Khớp 100% với `shared/hgb-rc2-store.js`) | Nhãn trạng thái trong Sandbox |
|---|---|---|
| **1. Pháp lý & Đầu mối** | **Tên VI / EN:** `[GIẢ LẬP] Nhà Đá Bản Cổ Đồng Văn Homestay` / `[MOCK] Ban Co Stone House Homestay Dong Van`<br>**Hộ kinh doanh mẫu:** Hộ kinh doanh Vàng Mí Pó (Mã ĐKHKD mẫu: `07A8001234`)<br>**Địa chỉ hành chính:** Thôn Bản Cổ, Xã Đồng Văn, Tỉnh Tuyên Quang *(Ngoài lõi Phố cổ Đồng Văn `1,4 km`)*<br>**Đầu mối mẫu:** Chủ cơ sở giữ sổ Vàng Mí Pó (`0988-000-201`) · Người thay thế Sùng Thị Mỷ (`0988-000-202`). | `MOCK_SANDBOX_FIXTURE` |
| **2. Hạng phòng (`RM-DV02-FAM`) & Căn vật lý** | **Tên VI / EN:** `Phòng Gia Đình Trình Tường Khép Kín` / `Private Earthen-Wall Family Room`<br>**Chế độ bán cấp hạng phòng:** `selling_mode = REQUEST_TO_BOOK` (`allocated_units = 0` trên `inventory_days`; quản lý qua căn vật lý định danh `physical_room_id = 'DV02-FAM-01'`).<br>**Sức chứa cứng (`CHECK`):** `max_adults = 2`, `max_children = 1` (`< 12 tuổi`), `max_total_guests = 3` (1 giường gỗ `1,8m` + 1 nệm phụ `1,2m`). **Từ chối `3 người lớn` hoặc `2 người lớn + 2 trẻ` (`422 CAPACITY_EXCEEDED`).**<br>**Không gian:** Phòng ngủ và phòng tắm nước nóng gián tiếp khép kín riêng; sân đá dùng chung gia đình chủ nhà; đi qua `6` bậc đá. | `MOCK_FIELD_CHECKED` *(Mốc mẫu: `05/12/2026`; tiếng gà sáng ghi `HOST_DECLARED`)* |
| **3. Đến nơi & Quy trình mất toàn bộ sóng** | **Tách 2 ghim tọa độ:**<br>• `pickup_pin` (`23.2798, 105.3592`): **Bãi đỗ Đầu Dốc Bản Cổ** (ô tô 4–16 chỗ đỗ qua đêm).<br>• `gate_pin` (`23.2804, 105.3598`): Đi bộ **`85m` đường bê tông phẳng + `6` bậc đá** tới cổng gỗ biển trắng *"Nhà Đá Bản Cổ"*.<br>**Quy trình đón khi mất cả dữ liệu 4G lẫn sóng thoại:** (1) Khách phải nhận mã `HGB-*` và lưu tệp Phiếu ngoại tuyến trước khi rời vùng có sóng (Quản Bạ / Yên Minh); (2) Nếu dự kiến đến trong khung `21:00–23:00`, khách báo trước `20:30` để chủ nhà bật sẵn đèn vàng cổng phụ và mở chốt ngoài cho khách có mã `HGB-*`; (3) Nếu xe đến nơi mất sạch sóng thoại và cổng khóa, điểm hẹn có Wi-Fi/điện thoại cố định gần nhất cách `180m` tại **Trạm dừng Đầu Dốc Bản Cổ (nhà số 02 đầu đường bê tông)**. | `MOCK_FIELD_CHECKED` |
| **4. Giá, Phụ thu & Khoản tùy chọn (Đồng nhất F01)** | **Giá phòng cơ sở (`RP-DV02-STD`):** CN–T5 = `700.000 ₫`; T6 (`18/12`) = `800.000 ₫`; T7 (`19/12`) = `1.000.000 ₫`; Thứ Bảy `26/12` để trống giá (`NULL`) để kiểm thử `PRICE_MISSING`.<br>**Phụ thu bắt buộc (`is_mandatory = true, is_commissionable = true`):**<br>• Chăn/nệm phụ trẻ `6–11 tuổi` (1 lần/kỳ) = **`100.000 ₫`**.<br>• Nhận phòng sớm từ `10:30–12:00` khi khách yêu cầu thêm trong báo giá (`EARLY_CHECKIN_AGREED`, 1 lần/kỳ) = **`150.000 ₫`**.<br>→ Kỳ `18–20/12`: **2 NL = `1.800.000 ₫`** (`Quote v1` mẫu) · **2 NL + 1 trẻ 7 tuổi = `1.900.000 ₫`** · **2 NL + 1 trẻ 7 tuổi + Nhận phòng sớm = `2.050.000 ₫`** (`Quote v2` mẫu).<br>**Khoản ăn tối tùy chọn (`is_mandatory = false, is_commissionable = false` — thống nhất toàn tài liệu):** Cơm tối gia đình đặt trước `17:00`: Người lớn = **`150.000 ₫/suất`**, Trẻ em (`6–11 tuổi`) = **`100.000 ₫/suất`**. Tách riêng hoàn toàn khỏi tổng bắt buộc và loại trừ khỏi căn cứ tính hoa hồng. | `MOCK_PARTNER_SIGNED` |
| **5. Thương mại & Hủy** | `PROPERTY_COLLECT` — Trả Tiền mặt VND hoặc VietQR trực tiếp cho Hộ KD Vàng Mí Pó (không có POS thẻ quốc tế). Hủy miễn phí trước `48h` so với `14:00` ngày đến. Hoa hồng `12%` chỉ tính trên tiền phòng + phụ thu lưu trú bắt buộc đã ở/thực thu. | `MOCK_CONTRACT_PARAMS` |

---

## 3. Sơ Đồ Ba Cổng và Kiến Trúc Mô-đun (Three-Portal Architecture)

```mermaid
flowchart TB
    subgraph Actors["Tác nhân sử dụng"]
        G["Du khách VI / EN<br/>(Mobile Web 360–390px + SW/File Offline Pass)"]
        P_REC["Đối tác: Lễ tân / Chủ giữ sổ<br/>(Lịch 3 thao tác, Giữ căn vật lý, Nhận đơn)"]
        P_FIN["Đối tác: Chủ ký HĐ / Kế toán cơ sở<br/>(Đối soát bảng kê & Duyệt STK)"]
        OPS["Ca trực Địa phương & Trưởng ca<br/>(SLA Queue, Sự cố, Đề xuất đổi chỗ)"]
        FIN["Kế toán & Chủ dự án<br/>(Quyết toán hoa hồng, Tham số ca & Kill-switch)"]
    end

    subgraph Portals["Ba Cổng Giao Diện (apps/web — Next.js/TS)"]
        P1["1. CỔNG KHÁCH (Guest Portal VI/EN)<br/>• Tìm theo cụm, kiểm sức chứa & bí danh ĐVHC<br/>• Đặt ngay (Allocated) / Gửi yêu cầu (Manual)<br/>• Xem & Đồng ý lại Báo giá mới (Quote v2)<br/>• Lưu & Mở Phiếu đến nơi khi tắt mạng thật"]
        P2["2. CỔNG ĐỐI TÁC (Partner Portal — RBAC)<br/>• Sửa tồn phân bổ, Giá đêm & Đóng mở bán<br/>• Chẩn đoán ô lịch ('Thiếu giá T7', 'Đã bán hết')<br/>• Cam kết giữ căn vật lý (manual_unit_commitments)<br/>• Tách khu vực Bảng kê tài chính (PARTNER_FINANCE)"]
        P3["3. CỔNG ĐIỀU HÀNH & TÀI CHÍNH (Ops & Finance)<br/>• Hàng đợi SLA theo khung giờ ca trực thực tế<br/>• Đề xuất đổi lịch/đổi chỗ (chờ khách ACCEPT)<br/>• Giám sát Outbox Email lỗi & Gửi lại<br/>• Khớp 2 sổ hoa hồng (FIN-FIX-01/02/03) & Kill-switch"]
    end

    subgraph Core["Lõi Nghiệp Vụ (packages/core + packages/contracts + packages/i18n)"]
        GUARD["Auth, RBAC, Scoped Token & Idempotency Guard<br/>(Kiểm quyền trước khi replay kết quả)"]
        INV["Dual-Ledger Inventory Engine<br/>(1) Allocated Counters · (2) Physical Room Commitments"]
        PRC["Pricing, Capacity & clock_timestamp() Guard<br/>(VND nguyên, Asia/Ho_Chi_Minh, Chặn khuyết giá)"]
        BKG["Atomic Booking & Safe Amendment Engine<br/>(Tạo đủ Request+Quote+Booking; Giữ đơn cũ nếu lỗi)"]
        FIN_M["Commission & No-Show Settlement Engine"]
    end

    subgraph DataAsync["Dữ Liệu Bền Vững & Worker"]
        DB[("PostgreSQL 16<br/>Row Locks · clock_timestamp()<br/>Partial Unique Indexes · Outbox")]
        WRK["apps/worker<br/>• Sweeper nhả Hold quá hạn đúng 1 lần<br/>• Outbox Email Retry<br/>• Cảnh báo SLA & Lịch cũ"]
    end

    G --> P1
    P_REC & P_FIN --> P2
    OPS & FIN --> P3
    P1 & P2 & P3 --> GUARD --> INV & PRC & BKG & FIN_M --> DB
    WRK <--> DB
```

---

## 4. Hành Trình Đầu-Cuối, Bảng Giờ Hẹn Ca Trực & Đối Chiếu Cam Kết Thực Tế

### 4.1. Bảng quy tắc tính mốc phản hồi yêu cầu thủ công (`Asia/Ho_Chi_Minh`)

Để loại bỏ lỗi hẹn nhầm *"sáng mai"* lúc `06:59` và khóa chặt đơn sát giờ ngoài ca (`U03` & Mục 4 Biên bản RC1), mọi hàm tính SLA ở cả API và giao diện dùng chung ma trận tham số sau *(các mốc giờ là tham số cấu hình chờ Chủ dự án chốt vận hành thật)*:

| Thời điểm khách thao tác (`t_now` ICT) | Trạng thái người trực (`shift_active`) | Khách chọn nhận phòng **Ngay hôm nay (`check_in == today`)** | Khách chọn nhận phòng **Ngày tương lai (`check_in > today`)** |
|---|---|---|---|
| **`00:00 – 06:59`** *(vd: `06:59` ngày `18/12`)* | `false` *(chưa mở ca sáng)* | Nếu `check_in == 18/12` (nhận chiều `14:00` cùng ngày): **Cho gửi yêu cầu**, hẹn phản hồi **`Trước 08:30 hôm nay (18/12)`** *(tuyệt đối không ghi "sáng mai")*. Nếu khách chọn ngày `17/12` đã qua: chặn **`422 INVALID_DATE_RANGE`** (thống nhất với Mục 8.2). | **Cho gửi yêu cầu**, hẹn phản hồi **`Trước 08:30 hôm nay (18/12 Giờ VN)`**. |
| **`07:00 – 21:14`** *(vd: `14:45` hoặc `21:14` ngày `18/12`)* | `true` *(đang có ca trực)* | Nếu `t_now <= late_checkin_notice_cutoff` (`20:30`) hoặc cơ sở còn nhận báo muộn trước `21:15`: **Cho gửi yêu cầu**, hẹn phản hồi **`min(t_now + 45 phút, 22:00 hôm nay)`** (vd: `14:45 → 15:30`; `21:14 → 21:59`). | **Cho gửi yêu cầu**, hẹn phản hồi **`min(t_now + 45 phút, 22:00 hôm nay)`**. |
| **`07:00 – 21:14`** *(Sự cố khuyết người trực)* | `false` *(không có Ops mở ca)* | **Khóa gửi yêu cầu cùng đêm (`422 OUTSIDE_OPERATING_HOURS`)**; gợi ý cơ sở `INSTANT_CONFIRM` có lễ tân/bảo vệ trực. | **Cho gửi yêu cầu**, ghi rõ đang chuyển ca và hẹn mốc ca kế tiếp đã xác nhận. |
| **`21:15 – 21:59`** *(Sau mốc cắt đơn cùng đêm `21:15`)* | `true` hoặc `false` | **Khóa gửi yêu cầu mới cùng đêm (`422 OUTSIDE_OPERATING_HOURS`)** vì không đủ thời gian xác minh sổ và đón khách an toàn. *(Đơn `CONFIRMED` từ trước vẫn được đón bình thường theo phiếu).* | **Cho gửi yêu cầu**, hẹn phản hồi **`Trước 08:30 ngày mai (19/12 Giờ VN)`**. |
| **`22:00 – 23:59`** *(vd: `22:20` ngày `18/12` — Ngoài ca)* | `false` *(đã đóng ca tối)* | **Khóa cứng cả nút giao diện lẫn bộ xử lý (`422 OUTSIDE_OPERATING_HOURS`)**; chỉ mở các hạng phòng `INSTANT_CONFIRM` có người mở cổng đêm (`MOCK-HG-01`). | **Cho gửi yêu cầu**, hẹn phản hồi chính xác có ngày: **`Trước 08:30 ngày 19/12/2026 (Giờ VN)`**. |

### 4.2. Bảng đối chiếu mọi cam kết hiển thị với quyền giữ phòng và ca trực thực tế

| Cam kết hiển thị trên UI (VI / EN) | Điều kiện dữ liệu & Quyền giữ phòng bắt buộc | Điều kiện Ca trực & Thực địa | Hành vi khi chưa đủ điều kiện / Chế độ Sandbox |
|---|---|---|---|
| **`"Xác nhận ngay"` / `"Instant confirm"`** | Cấp `room_types.selling_mode = 'INSTANT_CONFIRM'` VÀ mọi đêm trong `[check_in, check_out)` có `allocated_units - confirmed_units - held_units >= 1`, `stop_sell = false`, đủ `rate_days`. | Lễ tân + người mở cổng đêm đã kiểm chứng; giám sát đơn chưa `acknowledge`. | Thiếu 1 đêm tồn hoặc thiếu giá 1 đêm: tự động chặn đặt ngay, báo rõ đêm hết phòng / thiếu giá. |
| **`"Cần chủ nhà xác nhận · Phản hồi trước [Ngày + Giờ]"`** | `room_types.selling_mode = 'REQUEST_TO_BOOK'`; tính theo đúng bảng Mục 4.1. | Có nhân sự ca trực và đầu mối chủ nhà hoạt động; cam kết bao gồm cả phản hồi báo hết phòng đúng hẹn. | Sau `21:15` với `check_in == today`: khóa nút gửi yêu cầu. Khi mới gửi (`REQ-*`), hiển thị dải cảnh báo **`"CHƯA GIỮ PHÒNG"`** và ẩn hoàn toàn Phiếu đến nơi. |
| **`"Đã giữ phòng đến [HH:MM ICT]"`** | Đã có bản ghi `holds (ACTIVE)` + `manual_unit_commitments (HELD)` (hoặc `held_units` phân bổ) và `clock_timestamp() < LEAST(quote.expires_at, hold.expires_at)`. | Chủ nhà đã khoanh sổ cho căn vật lý cụ thể (`DV02-FAM-01`). | Quá mốc dù 1 mili-giây khi lấy khóa DB: từ chối `410 QUOTE_EXPIRED`, yêu cầu kiểm tra lại. |
| **`"Đã lưu ngoại tuyến trên thiết bị"`** | Chỉ hiển thị xanh khi `Booking` đạt `CONFIRMED` **và** dữ liệu phiếu thật của đúng mã đơn đó đã ghi thành công vào `CacheStorage/localStorage` (hoặc khách đã tải tệp `.html` độc lập). | Phiếu có dấu phiên bản (`Quote v1/v2`), thời điểm lưu, quy tắc xóa trên máy công cộng và hướng dẫn khi mất cả 4G lẫn sóng thoại. | Khi đang dùng công tắc mô phỏng giao diện hoặc trình duyệt chưa có Service Worker, ghi nhãn rõ: **`[MÔ PHỎNG GIAO DIỆN — Bấm tải tệp .html để dùng khi tắt mạng thật]`**. |
| **`"Hỗ trợ tìm chỗ thay thế hoặc hủy miễn phí khi cơ sở hết phòng"`** | Mở `ops_cases (OVERBOOKING_RELOCATION)`, bật `stop_sell` hạng/ngày lỗi. Trần tự quyết bù chênh lệch của Trưởng ca chỉ áp dụng khi Chủ dự án đã ký hạn mức ở Phụ lục A. | Khi chưa có hạn mức ủy quyền bằng văn bản, Trưởng ca chỉ có quyền **đề xuất phương án + trình cấp có thẩm quyền duyệt chi**, và chỉ đổi chỗ sau khi khách đồng ý. | Tuyệt đối không ghi con số `12–25 triệu ₫` minh họa của kế hoạch kinh doanh thành "quỹ đã duyệt". |

---

## 5. Mô Hình Dữ Liệu PostgreSQL 16, Hai Sổ Giữ Phòng & Hợp Đồng Quyền / Chống Lặp

### 5.1. Sơ đồ thực thể liên kết cập nhật RC2 (Dual-Ledger & Idempotency)

```mermaid
erDiagram
    PROPERTIES ||--o{ ROOM_TYPES : "owns"
    ROOM_TYPES ||--o{ PHYSICAL_ROOMS : "identifies manual units"
    ROOM_TYPES ||--o{ INVENTORY_DAYS : "allocated counters"
    ROOM_TYPES ||--o{ RATE_PLANS : "shared pool"
    RATE_PLANS ||--o{ RATE_DAYS : "nightly VND"

    ROOM_TYPES ||--o{ BOOKING_REQUESTS : "targets"
    BOOKING_REQUESTS ||--o{ HOLDS : "creates"
    HOLDS ||--o{ HOLD_NIGHTS : "allocated nights"
    PHYSICAL_ROOMS ||--o{ MANUAL_UNIT_COMMITMENTS : "locks unit x stay_date"
    HOLDS ||--o{ MANUAL_UNIT_COMMITMENTS : "backs manual lock"

    BOOKING_REQUESTS ||--o{ QUOTES : "versions"
    BOOKING_REQUESTS ||--o| BOOKINGS : "max 1 booking"
    QUOTES ||--o| BOOKINGS : "active_quote_id"
    BOOKINGS ||--o{ BOOKING_AMENDMENTS : "proposes rev+1"
    BOOKINGS ||--o{ GUEST_ACCESS_TOKENS : "scoped capabilities"
    IDEMPOTENCY_RECORDS }o--|| BOOKING_REQUESTS : "guards mutations"
```

### 5.2. Đặc tả chi tiết Schema sửa đổi trong RC2 (`B01`, `B03`, `B04`, `F01`)

```sql
-- 1. Chế độ bán và giới hạn sức chứa đặt ở cấp Hạng phòng (Giải quyết B04 & B05)
CREATE TABLE room_types (
  id UUID PRIMARY KEY,
  property_id UUID NOT NULL REFERENCES properties(id),
  code VARCHAR(40) NOT NULL UNIQUE, -- 'RM-HG01-DLX', 'RM-DV02-FAM'
  selling_mode VARCHAR(24) NOT NULL CHECK (selling_mode IN ('INSTANT_CONFIRM', 'REQUEST_TO_BOOK', 'CLOSED')),
  max_adults SMALLINT NOT NULL CHECK (max_adults >= 1),
  max_children SMALLINT NOT NULL DEFAULT 0 CHECK (max_children >= 0),
  max_total_guests SMALLINT NOT NULL CHECK (max_total_guests >= max_adults),
  status VARCHAR(20) NOT NULL DEFAULT 'PUBLISHED'
);

-- 2A. Sổ 1 — Bộ đếm Quỹ phòng Phân bổ riêng (Dành cho INSTANT_CONFIRM / SYSTEM_ALLOCATION)
CREATE TABLE inventory_days (
  room_type_id UUID NOT NULL REFERENCES room_types(id),
  stay_date DATE NOT NULL, -- Theo lịch Asia/Ho_Chi_Minh, [check_in, check_out)
  allocated_units INTEGER NOT NULL DEFAULT 0,
  held_units INTEGER NOT NULL DEFAULT 0,
  confirmed_units INTEGER NOT NULL DEFAULT 0,
  stop_sell BOOLEAN NOT NULL DEFAULT false,
  closed_to_arrival BOOLEAN NOT NULL DEFAULT false,
  min_stay_nights SMALLINT NOT NULL DEFAULT 1,
  diagnostic_reason_code VARCHAR(40),
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (room_type_id, stay_date),
  CONSTRAINT chk_alloc_non_neg CHECK (allocated_units >= 0 AND held_units >= 0 AND confirmed_units >= 0),
  CONSTRAINT chk_alloc_cap CHECK (confirmed_units + held_units <= allocated_units)
);

-- 2B. Sổ 2 — Căn vật lý & Cam kết giữ thủ công (Giải quyết triệt để B01 khi allocated_units = 0)
CREATE TABLE physical_rooms (
  id UUID PRIMARY KEY,
  room_type_id UUID NOT NULL REFERENCES room_types(id),
  unit_code VARCHAR(40) NOT NULL, -- Định danh ổn định: 'DV02-FAM-01'
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (room_type_id, unit_code)
);

CREATE TABLE holds (
  id UUID PRIMARY KEY,
  booking_request_id UUID NOT NULL REFERENCES booking_requests(id),
  room_type_id UUID NOT NULL REFERENCES room_types(id),
  hold_source VARCHAR(32) NOT NULL CHECK (hold_source IN ('SYSTEM_ALLOCATION', 'MANUAL_HOST_COMMITMENT')),
  committed_by_actor_id UUID,
  committed_by_name VARCHAR(120) NOT NULL,
  commitment_channel VARCHAR(32) NOT NULL CHECK (commitment_channel IN ('SYSTEM', 'PARTNER_PORTAL', 'OPS_PHONE_VERIFIED', 'OPS_ZALO_VERIFIED')),
  status VARCHAR(24) NOT NULL CHECK (status IN ('ACTIVE', 'CONSUMED', 'RELEASED_EXPIRED', 'RELEASED_CANCELLED')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ
);

CREATE TABLE manual_unit_commitments (
  id UUID PRIMARY KEY,
  physical_room_id UUID NOT NULL REFERENCES physical_rooms(id),
  stay_date DATE NOT NULL,
  hold_id UUID NOT NULL REFERENCES holds(id),
  booking_id UUID REFERENCES bookings(id),
  state VARCHAR(20) NOT NULL CHECK (state IN ('HELD', 'CONFIRMED', 'RELEASED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  released_at TIMESTAMPTZ
);

-- Ràng buộc chống giữ trùng / bán trùng căn vật lý cho mọi đêm chồng lấn ở chế độ giữ tay:
CREATE UNIQUE INDEX uq_active_manual_unit_night
  ON manual_unit_commitments (physical_room_id, stay_date)
  WHERE state IN ('HELD', 'CONFIRMED');

-- 3. Bảng Chống gửi lặp thống nhất cho mọi thao tác ghi (Giải quyết B03)
CREATE TABLE idempotency_records (
  actor_fingerprint VARCHAR(128) NOT NULL, -- 'guest_tok:<sha256>' hoặc 'user:<uuid>' hoặc 'anon_ip_session:<hash>'
  operation_code VARCHAR(48) NOT NULL,     -- 'INSTANT_BOOK', 'CREATE_REQUEST', 'ISSUE_QUOTE', 'ACCEPT_QUOTE', 'PROPOSE_AMEND', 'ACCEPT_AMEND'
  resource_scope VARCHAR(80) NOT NULL,     -- 'room:RM-HG01-DLX', 'req:<uuid>', 'quote:<uuid>', 'booking:<uuid>'
  idempotency_key UUID NOT NULL,           -- Bắt buộc chuẩn UUIDv4
  request_payload_sha256 CHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),
  http_status SMALLINT,
  response_body_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (actor_fingerprint, operation_code, resource_scope, idempotency_key)
);

-- 4. Token khách phân tách rõ từng quyền hành động (Giải quyết B03)
CREATE TABLE guest_access_tokens (
  id UUID PRIMARY KEY,
  booking_request_id UUID NOT NULL REFERENCES booking_requests(id),
  booking_id UUID REFERENCES bookings(id),
  token_sha256 CHAR(64) NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL,
  -- Tập giá trị hợp lệ: 'REQUEST_READ', 'REQUEST_WITHDRAW', 'QUOTE_ACCEPT',
  -- 'BOOKING_READ_PASS', 'AMENDMENT_REQUEST', 'AMENDMENT_ACCEPT'
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);
```

### 5.3. Bảng hợp đồng Người gọi × Tài nguyên × Thao tác × Quyền × Khóa chống lặp (`B03`)

**Quy tắc bất biến khi thực thi:** Mọi API ghi phải chạy theo thứ tự: **(1) Xác thực người gọi & Kiểm tra quyền/scope trên đúng tài nguyên → (2) Kiểm tra định dạng `Idempotency-Key` (UUIDv4) & Tra bảng `idempotency_records` → (3) Nếu trùng khóa + khớp `request_payload_sha256` thì phát lại kết quả cũ; nếu trùng khóa + lệch hash thì trả `422 IDEMPOTENCY_PAYLOAD_MISMATCH`; nếu chưa có thì khóa tài nguyên nghiệp vụ và thực thi.** Kẻ không có quyền gửi mò `Idempotency-Key` của người khác luôn bị chặn `401/403` ở Bước 1, không bao giờ đọc được kết quả lưu sẵn.

| Thao tác (`operation_code`) | Endpoint | Người gọi hợp lệ & Scope bắt buộc | Tài nguyên khóa (`resource_scope`) | Hành vi khi cùng khóa + cùng nội dung | Hành vi khi **khác khóa** nhưng gọi lặp cùng tài nguyên |
|---|---|---|---|---|---|
| `INSTANT_BOOK` | `POST /api/v1/bookings/instant` | Công khai (phiên khách mới) | `room:{room_type_id}` | Trả lại `201` + cùng `booking_code` & `scoped_token` đã cấp. | Coi là lượt đặt độc lập thứ hai → kiểm lại tồn thực tế; nếu vừa lấy căn cuối sẽ nhận `409 INVENTORY_UNAVAILABLE`. |
| `CREATE_REQUEST` | `POST /api/v1/requests` | Công khai (phiên khách mới) | `room:{room_type_id}` | Trả lại `201` + cùng `request_code` & `scoped_token` (`REQUEST_READ`, `REQUEST_WITHDRAW`, `QUOTE_ACCEPT`). | Tạo mã yêu cầu mới độc lập (kiểm giới hạn chống spam theo SĐT/IP). |
| `ISSUE_QUOTE` | `POST /api/v1/requests/{id}/quotes` | `PARTNER_OWNER`, `PARTNER_RECEPTION` *(của đúng cơ sở)* hoặc `OPS_AGENT`, `SHIFT_LEAD` | `req:{request_id}` | Trả lại `201` + cùng `quote_id` (`version` không tăng thêm). | Nếu đơn chưa `CONFIRMED`: tạo phiên bản mới `Quote v(n+1)` và chuyển bản trước sang `SUPERSEDED`; nếu đơn đã `CONFIRMED`: trả `409 BOOKING_ALREADY_CONFIRMED`. |
| `ACCEPT_QUOTE` | `POST /api/v1/quotes/{id}/accept` | **Chỉ Khách** mang `Scoped Token` của đúng `booking_request_id` có scope **`QUOTE_ACCEPT`** *(Đối tác và Ops không được gọi)* | `req:{request_id}` | Trả lại `200/201` + đúng `booking_code` (`HGB-*`) và gói `Arrival Pass` đã chốt. | Khóa dòng `booking_requests` + `UNIQUE(booking_request_id)` trên `bookings` chặn tạo đơn thứ hai → trả `409 REQUEST_ALREADY_CONFIRMED` kèm `booking_code` hiện hữu. |
| `PROPOSE_AMEND` | `POST /api/v1/bookings/{id}/amendments/propose` | Khách (`AMENDMENT_REQUEST` — với phòng phân bổ tự tính giá) HOẶC `PARTNER_OWNER` / `OPS_AGENT` (đề xuất báo giá đổi ngày cho đơn giữ tay) | `booking:{booking_id}` | Trả lại cùng `amendment_id` (`status = PROPOSED`) và chênh lệch `delta_vnd`. | Chuyển đề xuất `PROPOSED` cũ chưa duyệt sang `SUPERSEDED`, giữ tạm đêm mới và phát hành đề xuất mới. |
| `ACCEPT_AMEND` | `POST /api/v1/bookings/{id}/amendments/{aid}/accept` | **Chỉ Khách** mang `Scoped Token` của đúng `booking_id` có scope **`AMENDMENT_ACCEPT`** *(Tách tuyệt đối khỏi quyền đề xuất của Ops/Đối tác)* | `booking:{booking_id}` | Trả lại `200` + `Booking` ở `amendment_revision` đã nâng. | Nếu đề xuất đã được chấp nhận trước đó: trả `409 AMENDMENT_ALREADY_COMMITTED`; nếu đã hết hạn/hết tồn: rollback giữ nguyên `Booking` cũ. |


### 5.4. Ma trận phân quyền RBAC và cô lập đa đối tác (Tenant Isolation)

| Hành động / Dữ liệu | Khách (`Scoped Token`) | Lễ tân (`PARTNER_RECEPTION`) | Chủ cơ sở (`PARTNER_OWNER`) | Kế toán cơ sở (`PARTNER_FINANCE`) | Nhân viên ca (`OPS_AGENT`) | Trưởng ca (`SHIFT_LEAD`) | Quản lý cung (`SUPPLY_MGR`) | Kế toán sàn (`FINANCE_ADMIN`) | Chủ dự án (`PROJECT_OWNER`) |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| Xem trạng thái yêu cầu (`REQUEST_READ`) / Phiếu đến nơi (`BOOKING_READ_PASS`) | **Đọc** *(đúng đơn mình)* | Đọc *(cơ sở mình)* | Đọc *(cơ sở mình)* | Không | Đọc *(theo ca)* | Đọc | Không | Không | Kiểm toán |
| Xem lịch / đơn của **cơ sở đối tác khác** | **Cấm (`403`)** | **Cấm (`403`)** | **Cấm (`403`)** | **Cấm (`403`)** | Theo ca trực | Toàn bộ 2 cụm | Theo cụm | Chế độ kế toán | Toàn bộ |
| Sửa tồn phân bổ / Đóng bán (`stop_sell`) | Không | **Ghi** *(không giảm dưới `confirmed + held`)* | **Ghi** | Không | Không | **Dừng bán khẩn (Kill-switch)** | **Ghi** *(onboarding)* | Khóa khi quá hạn nợ | **Toàn quyền** |
| Cam kết giữ căn vật lý thủ công & Phát hành `Quote` | Không | **Ghi** *(cơ sở mình)* | **Ghi** *(cơ sở mình)* | Không | **Ghi** *(kèm bằng chứng gọi chủ)* | **Ghi** | Không | Không | Không |
| Chấp nhận `Quote` (`QUOTE_ACCEPT`) hoặc Chấp nhận đổi đơn (`AMENDMENT_ACCEPT`) | **Chỉ Khách có Scope tương ứng** | **Cấm (`403`)** | **Cấm (`403`)** | **Cấm (`403`)** | **Cấm (`403`)** | **Cấm (`403`)** | **Cấm (`403`)** | **Cấm (`403`)** | **Cấm (`403`)** |
| Đề xuất phương án đổi lịch (`PROPOSE_AMEND`) | Gửi yêu cầu đổi (`AMENDMENT_REQUEST`) | Đề xuất *(cơ sở mình)* | Đề xuất *(cơ sở mình)* | Không | Đề xuất *(kèm xác nhận chủ)* | Đề xuất | Không | Không | Không |
| Đề xuất đổi chỗ sự cố (`OVERBOOKING_RELOCATION`) & Bù chênh lệch | **Khách phải đồng ý nơi mới** | Xác nhận nhận khách | Xác nhận sự cố | Xem phí chịu | Soạn phương án | **Đề xuất / Duyệt trong trần đã ký** | Phối hợp phòng | Hạch toán bên chịu | **Duyệt vượt trần / Khi chưa ủy quyền** |
| Xem & Xác nhận bảng kê hoa hồng / Đổi STK ngân hàng | Không | **Cấm (`403`)** | **Đọc & Phản hồi** | **Đọc & Xác nhận** | Không | Không | Xem tổng hợp | **Đối soát & Xác minh độc lập STK** | **Duyệt quyết toán** |
| Sửa tổng tiền VND đã chốt hoặc ẩn đánh giá bất lợi hợp lệ | **Cấm** | **Cấm** | **Cấm** | **Cấm** | **Cấm tuyệt đối** | **Cấm** | **Cấm** | Điều chỉnh công nợ có duyệt | Kiểm toán log |

---

## 6. Ma Trận Trạng Thái Ba Vòng Đời (Cập Nhật Tách Sổ `B01` & Kiểm Hạn `clock_timestamp()` `B02`)

### 6.1. Sơ đồ trạng thái tổng hợp

```mermaid
stateDiagram-v2
    direction TB

    state "Vòng đời 1: Yêu cầu & Báo giá (BookingRequest / Quote)" as L1 {
        [*] --> RECEIVED : POST /requests hoặc /bookings/instant
        RECEIVED --> AWAITING_HOST : REQUEST_TO_BOOK (Hợp lệ theo Mục 4.1)
        RECEIVED --> ACCEPTED : INSTANT_CONFIRM (Ghi Request + Quote v1 + Khóa tồn phân bổ)
        AWAITING_HOST --> QUOTED : Giữ căn vật lý (HELD) & Phát hành Quote v1
        AWAITING_HOST --> DECLINED : Chủ báo hết phòng
        AWAITING_HOST --> WITHDRAWN : Khách rút yêu cầu (REQUEST_WITHDRAW)
        QUOTED --> QUOTED : Cập nhật hợp lệ sức chứa/ngày -> Khóa đêm mới -> v1 SUPERSEDED, phát hành v2
        QUOTED --> ACCEPTED : Khách gọi accept khi clock_timestamp() < LEAST(quote.exp, hold.exp)
        QUOTED --> REVERIFY_REQUIRED : clock_timestamp() >= hạn giữ (Nhả Hold đúng 1 lần)
        REVERIFY_REQUIRED --> QUOTED : Chủ xác nhận giữ lại -> Hold mới + Quote v(n+1)
        REVERIFY_REQUIRED --> EXPIRED : Hết phòng / Đóng yêu cầu
    }

    state "Vòng đời 2: Đơn xác nhận & Lưu trú (Booking)" as L2 {
        ACCEPTED --> CONFIRMED : Sinh mã HGB-* + Outbox + Arrival Pass
        CONFIRMED --> AMENDMENT_PENDING : PROPOSE_AMEND (Giữ tạm đêm mới, giữ nguyên đêm cũ)
        AMENDMENT_PENDING --> CONFIRMED : Khách ACCEPT_AMEND kịp hạn (rev+1) HOẶC Lỗi/Hết hạn (Rollback giữ nguyên rev cũ)
        CONFIRMED --> CHECKED_IN : Khách nhận phòng
        CONFIRMED --> CANCELLED_BY_GUEST : Khách hủy theo policy_snapshot
        CONFIRMED --> CANCELLED_BY_PARTNER : Cơ sở báo sự cố (Bật stop_sell ngay)
        CANCELLED_BY_PARTNER --> RELOCATED : Khách đồng ý đổi sang cơ sở B
        CONFIRMED --> NO_SHOW_VERIFIED : Đối chiếu cơ sở + Đủ bằng chứng liên hệ dự phòng
        CHECKED_IN --> COMPLETED : Trả phòng & Ghi nhận thực thu
    }
```

### 6.2. Bảng chuyển trạng thái, điều kiện sau khóa và biến đổi bản ghi chính xác

| Vòng đời | Chuyển trạng thái | Tác nhân & Quyền | Điều kiện kiểm tra **SAU KHI lấy khóa `FOR UPDATE`** | Biến đổi dữ liệu theo đúng loại sổ (`SYSTEM_ALLOCATION` vs `MANUAL_HOST_COMMITMENT`) | Mã lỗi chuẩn & HTTP |
|---|---|---|---|---|---|
| **L1** | `(Mới)` → `ACCEPTED` + `Booking CONFIRMED` | Khách (`POST /bookings/instant`) | `room_type.selling_mode = 'INSTANT_CONFIRM'`, sức chứa hợp lệ, đủ dòng `inventory_days` & `rate_days` mọi đêm `[ci, co)`, `stop_sell = false`, `confirmed_units + held_units < allocated_units`, khớp `pricing_fingerprint`, hợp lệ `late_checkin_cutoff` theo `clock_timestamp()`. | Ghi `booking_requests (ACCEPTED)` → `quotes (v1, ACCEPTED)` → `UPDATE inventory_days SET confirmed_units = confirmed_units + 1` *(chỉ đúng `room_type_id` & `[ci, co)`, không chạm `held_units`)* → `bookings (CONFIRMED)` → `guest_access_tokens` → `booking_events` → `outbox_messages`. | `409 INVENTORY_UNAVAILABLE`<br>`422 PRICE_MISSING`<br>`422 CAPACITY_EXCEEDED`<br>`409 PRICING_VERSION_CONFLICT` |
| **L1** | `(Mới)` → `AWAITING_HOST` | Khách (`POST /requests`) | Sức chứa hợp lệ, ngày `co > ci`, đủ giá tham chiếu (hoặc cho phép hỏi giá theo cấu hình), đạt ma trận giờ trực Mục 4.1 tại `clock_timestamp()`. | Ghi `booking_requests (AWAITING_HOST)` + `guest_access_tokens (REQUEST_READ, REQUEST_WITHDRAW, QUOTE_ACCEPT)` + `outbox_messages`. Không đụng `inventory_days` và chưa tạo `manual_unit_commitments`. | `422 OUTSIDE_OPERATING_HOURS`<br>`422 CAPACITY_EXCEEDED`<br>`422 INVALID_DATE_RANGE` |
| **L1** | `AWAITING_HOST` → `QUOTED (v1)` | Đối tác / `OPS_AGENT` | Đơn đang `AWAITING_HOST`, sức chứa hợp lệ, đủ giá mọi đêm, `expires_at > clock_timestamp()`. | • **Nếu giữ tay (`allocated=0`):** `INSERT holds (ACTIVE, MANUAL_HOST_COMMITMENT)` + `INSERT manual_unit_commitments (state='HELD')` cho `physical_room_id × từng đêm` *(nếu trùng ném `23505` → `409 HOLD_CONFLICT`, bộ đếm `inventory_days` giữ nguyên `0`)*.<br>• **Nếu giữ từ quỹ phân bổ:** `held_units += 1` trên `inventory_days` + `INSERT hold_nights`.<br>• Ghi `quotes (v1, ISSUED)` và cập nhật `active_quote_id = v1`. | `409 HOLD_CONFLICT`<br>`422 PRICE_MISSING`<br>`422 CAPACITY_EXCEEDED` |
| **L1** | `QUOTED (v1)` → `QUOTED (v2)` (`v1` → `SUPERSEDED`) | Đối tác / `OPS_AGENT` | Khóa `booking_requests` & `holds`: đơn chưa `CONFIRMED`; kiểm tra sức chứa mới hợp lệ; nếu thêm đêm mới phải khóa & ghi `manual_unit_commitments (HELD)` (hoặc `held_units += 1`) cho các đêm mới **trước khi** hạ `v1`. | Nếu thêm/bớt đêm thành công: nhả các đêm bớt (`state='RELEASED'`), đánh dấu `Quote v1` → `SUPERSEDED`, tạo `Quote v2 (ISSUED)`, cập nhật `active_quote_id = v2` và `holds.expires_at`. **Nếu khóa đêm mới thất bại: `ROLLBACK`, giữ nguyên `Quote v1` và các đêm cũ.** | `409 HOLD_CONFLICT`<br>`422 CAPACITY_EXCEEDED`<br>`409 BOOKING_ALREADY_CONFIRMED` |
| **L1** | `QUOTED` → `ACCEPTED` + `Booking CONFIRMED` | Khách (`QUOTE_ACCEPT`) | Khóa theo thứ tự: `booking_requests` → `quotes` → `holds` → (`manual_unit_commitments` hoặc `inventory_days`). Đọc **`v_ts := clock_timestamp()`** [PostgreSQL 16]: kiểm `quote.id = request.active_quote_id` (nếu cũ trả `QUOTE_SUPERSEDED`), `quote.status = 'ISSUED'`, `hold.status = 'ACTIVE'`, và **`v_ts < LEAST(quote.expires_at, hold.expires_at)`** (nếu `v_ts >=` trả `QUOTE_EXPIRED`). | `holds.status = 'CONSUMED'`, `quotes.status = 'ACCEPTED'`.<br>• **Nếu `MANUAL_HOST_COMMITMENT`:** `UPDATE manual_unit_commitments SET state = 'CONFIRMED', booking_id = $b_id WHERE hold_id = $h_id AND state = 'HELD'` *(không chạm `inventory_days`)*.<br>• **Nếu `SYSTEM_ALLOCATION`:** `UPDATE inventory_days SET held_units = held_units - 1, confirmed_units = confirmed_units + 1`.<br>Sinh `bookings (CONFIRMED)` + nâng scope token `BOOKING_READ_PASS`, `AMENDMENT_REQUEST`, `AMENDMENT_ACCEPT`. | `410 QUOTE_EXPIRED`<br>`409 QUOTE_SUPERSEDED`<br>`409 REQUEST_ALREADY_CONFIRMED` |
| **L1** | `QUOTED` → `REVERIFY_REQUIRED` | Worker Sweeper hoặc nhánh xử lý hết hạn | Khóa `holds` & `quotes`: `clock_timestamp() >= LEAST(quote.expires_at, hold.expires_at)` và `hold.status = 'ACTIVE'`. Câu lệnh `UPDATE holds ... WHERE id = $1 AND status = 'ACTIVE'` đảm bảo **giải phóng đúng 1 lần duy nhất**. | `holds.status = 'RELEASED_EXPIRED'`, `quotes.status = 'EXPIRED'`, `request.status = 'REVERIFY_REQUIRED'`.<br>• **Giữ tay:** `manual_unit_commitments.state = 'RELEASED'` + đẩy `outbox` nhắc chủ nhà nhả sổ giấy.<br>• **Phân bổ:** `inventory_days.held_units -= 1`. | `410 QUOTE_EXPIRED` |
| **L2** | `CONFIRMED` → `AMENDMENT_PENDING` → `CONFIRMED (rev+1)` | Đề xuất (`PROPOSE_AMEND`) → Khách duyệt (`ACCEPT_AMEND`) | Pha `PROPOSE`: giữ nguyên các đêm giao nhau, chỉ tạo `Hold` tạm cho **các đêm mới tăng thêm** (`added_nights`). Pha `ACCEPT`: khóa `bookings` → `amendment` → `hold_mới` → các đêm cũ cần nhả (`removed_nights`), kiểm `clock_timestamp() < amendment_expires_at`. | **Khi `ACCEPT` thành công:** chuyển `added_nights` sang `CONFIRMED`, giải phóng `removed_nights` (`confirmed_units -= 1` hoặc `state='RELEASED'`), nâng `amendment_revision += 1` và `active_quote_id = quote_mới` trong **1 giao dịch**. **Khi thất bại/hết hạn:** chỉ giải phóng `Hold` tạm của `added_nights`; đơn gốc, giá gốc và `existing_nights` giữ nguyên 100%. | `409 AMENDMENT_INVENTORY_UNAVAILABLE`<br>`410 QUOTE_EXPIRED`<br>`403 FORBIDDEN_ROLE` |

---

## 7. Đặc Tả Hai Màn Hình Mobile VI/EN, Landing Page, Tương Phản Màu & Lưu Ngoại Tuyến

### 7.1. Đóng gói tài nguyên tương đối (Không phụ thuộc CDN hay đường dẫn máy cá nhân — `U06`)

Toàn bộ gói giao diện RC2 sử dụng **đường dẫn tương đối cùng thư mục** để mở được trên mọi máy tính/điện thoại:
- Hệ thống thiết kế & bảng màu đã nạp thực tế: [MASTER.md](./MASTER.md) và `<link rel="stylesheet" href="./tokens.css" />` ([tokens.css](./tokens.css)).
- Kho dữ liệu lịch 30 ngày, tính giá, kiểm sức chứa và lưu trạng thái giao dịch dùng chung giữa hai trang: `<script src="./shared/hgb-rc2-store.js"></script>` ([shared/hgb-rc2-store.js](./shared/hgb-rc2-store.js)).
- Service Worker phục vụ tải lại trang khi ngắt mạng thật: [sw.js](./sw.js).
- Hai nguyên mẫu nối trực tiếp với nhau: [landing_page_ha_giang_booking.html](./landing_page_ha_giang_booking.html) ↔ [mobile_screens_vi_en.html](./mobile_screens_vi_en.html).

### 7.2. Bảng công bố độ tương phản màu thực đo (WCAG 2.2 Relative Luminance — `U06`)

*Phân biệt hai tiêu chuẩn đánh giá:* (1) **WCAG 2.2 AA** yêu cầu chữ thường `>= 4.5:1`, chữ lớn/thành phần giao diện `>= 3.0:1`, kích thước mục tiêu con trỏ web tối thiểu `24×24 CSS px`; (2) **Mục tiêu chất lượng dự án Hà Giang Booking** đặt cao hơn cho thiết bị di động vùng cao: mọi nút và điều khiển chạm đạt **`>= 44×44 CSS px`** và không tràn ngang ở `360px` (`scrollWidth <= 360px`).

| Cặp màu ngữ nghĩa trong `tokens.css` (Đo `sRGB` đặc `alpha=1` bằng `scripts/compute-contrast.mjs`) | Mã Hex (Light Mode) | Tỷ lệ Contrast (Light) | Mã Hex (Dark Mode) | Tỷ lệ Contrast (Dark) | Đánh giá ngưỡng màu |
|---|---|---:|---|---:|---|
| Chữ chính / Nền trang (`--color-foreground` / `--color-background`) | `#0F172A` / `#FAF9F6` | **16.96 : 1** | `#F8FAFC` / `#0F172A` | **17.06 : 1** | AAA (`>= 7:1`) |
| Chữ chính / Mặt thẻ (`--color-card-foreground` / `--color-card`) | `#0F172A` / `#FFFFFF` | **17.85 : 1** | `#F8FAFC` / `#1E293B` | **13.98 : 1** | AAA (`>= 7:1`) |
| Chữ phụ / Mặt thẻ (`--color-muted-foreground` / `--color-card`) | `#334155` / `#FFFFFF` | **10.35 : 1** | `#CBD5E1` / `#1E293B` | **9.85 : 1** | AAA (`>= 7:1`) |
| Chữ phụ / Nền phụ (`--color-muted-foreground` / `--color-muted`) | `#334155` / `#F1F5F9` | **9.45 : 1** | `#CBD5E1` / `#334155` | **6.97 : 1** | AAA (Light) / AA (Dark) |
| Nút hành động chính (`--color-on-primary` / `--color-primary`) | `#FFFFFF` / `#0F766E` | **5.47 : 1** | `#042F2E` / `#2DD4BF` | **7.77 : 1** | AA (Light) / AAA (Dark) |
| Huy hiệu Xác nhận ngay (`--color-instant-fg` / `--color-instant-bg`) | `#14532D` / `#DCFCE7` | **8.30 : 1** | `#86EFAC` / `#052E16` | **10.62 : 1** | AAA (`>= 7:1`) |
| Huy hiệu Giữ sổ thủ công (`--color-manual-fg` / `--color-manual-bg`) | `#78350F` / `#FEF3C7` | **8.15 : 1** | `#FDE68A` / `#451A03` | **12.03 : 1** | AAA (`>= 7:1`) |
| Thông báo lỗi / Hết phòng (`--color-danger-fg` / `--color-danger-bg`) | `#7F1D1D` / `#FEE2E2` | **8.20 : 1** | `#FECACA` / `#450A0A` | **11.16 : 1** | AAA (`>= 7:1`) |
| Thông báo thông tin (`--color-info-fg` / `--color-info-bg`) | `#0C4A6E` / `#E0F2FE` | **8.24 : 1** | `#BAE6FD` / `#082F49` | **10.46 : 1** | AAA (`>= 7:1`) |

### 7.3. Quy định nghiêm ngặt cho Phiếu Đến Nơi Ngoại Tuyến (`U01`, `U04`)

1. **Một bản ghi giao dịch xuyên suốt:** Khi khách chọn gói `BB` (`2.140.000 ₫`) ở `MOCK-HG-01` hoặc chấp nhận `Quote v2` (`2.050.000 ₫`) ở `MOCK-DV-02`, chính bản ghi giao dịch đó (mã đơn, tên cơ sở, địa chỉ ĐVHC, hạng phòng, gói giá, phiên bản `Quote`, tổng VND, tọa độ bãi đỗ/cổng, sơ đồ SVG tương ứng) được truyền sang Màn hình 2.
2. **Tách tuyệt đối trạng thái `AWAITING_HOST` (`REQ-*`) và `CONFIRMED` (`HGB-*`):**
   - Khi đơn mới ở trạng thái `AWAITING_HOST` (`REQ-*`): Màn hình 2 **chỉ hiển thị Biên nhận Yêu cầu đang chờ**, giờ hẹn phản hồi theo Mục 4.1 và cảnh báo đỏ không di chuyển tới cơ sở; **ẩn hoàn toàn** bảng số tiền phải trả tại quầy, sơ đồ cổng vào chi tiết và số điện thoại gác cổng đêm để khách không thể dùng nhầm như phiếu nhận phòng.
   - Chỉ khi đơn đạt `CONFIRMED` (`HGB-*`): Hệ thống mới cấp và lưu `Offline Arrival Pass`.
3. **Hai tầng lưu ngoại tuyến thật + Quy tắc nhận biết phiếu cũ & xóa dữ liệu:**
   - **Tầng 1 (Khi chạy qua HTTP/HTTPS):** Service Worker (`./sw.js`) lưu bộ khung trang + `tokens.css` + `shared/hgb-rc2-store.js` vào `CacheStorage`, còn dữ liệu đơn xác nhận lưu trong `localStorage` kèm `pass_revision`, `quote_version`, `saved_at_ict`, `valid_until_ict` (`check_out + 48h`). Khi tắt toàn bộ Wi-Fi/4G và bấm Reload hoặc đóng tab mở lại, trang vẫn dựng lại đầy đủ phiếu của đúng đơn vừa đặt.
   - **Tầng 2 (Mọi môi trường, kể cả `file://` hoặc tắt sạch dữ liệu + sóng thoại):** Nút **"Tải tệp Phiếu độc lập (.html) về máy"** sinh tệp `HGB-<code>-offline-pass.html` tự chứa 100% CSS/SVG/dữ liệu đơn để mở trực tiếp từ trình quản lý tệp của điện thoại.
   - **Nhận biết phiếu cũ & Xóa dữ liệu:** Mỗi phiếu in rõ `Phiên bản: Quote v{n} · Rev {r}`. Nếu đơn được sửa lịch lên `Rev 1`, bản mở lại khi có mạng sẽ gắn cảnh báo đỏ `PHIẾU CŨ ĐÃ ĐƯỢC THAY BẰNG REV 1`. Trên máy mượn/máy công cộng, có nút **"Xóa phiếu đã lưu trên thiết bị này"** và tự động dọn bản lưu sau `valid_until_ict`.

---

## 8. Hợp Đồng Các API T0 & Bảng Mã Lỗi Đã Đồng Nhất (`B03`, `B04`, `B05`)

Mọi yêu cầu ghi bắt buộc gửi header `Idempotency-Key: <UUIDv4>` hợp lệ (ví dụ: `f47ac10b-58cc-4372-a567-0e02b2c3d479`) và `Accept-Language: vi | en`.

### 8.1. Danh sách Endpoint T0

| Endpoint | Quyền & Scope bắt buộc | Hợp đồng xử lý chính trong RC2 |
|---|---|---|
| `GET /api/v1/stays` | Công khai | Kiểm tra `check_out > check_in`, sức chứa `adults`/`children_ages`, địa bàn (trả `OUTSIDE_PILOT_CLUSTER` cho Pả Vi/Mèo Vạc), tính tổng VND trọn kỳ cho từng gói giá và trả mốc hẹn phản hồi theo `clock_timestamp()` (Mục 4.1). |
| `POST /api/v1/bookings/instant` | Công khai + `Idempotency-Key (UUIDv4)` | Áp dụng cho `room_types.selling_mode = 'INSTANT_CONFIRM'`. Thực thi giao dịch nguyên tử tạo đủ `booking_requests` → `quotes (v1)` → trừ `inventory_days` đúng hạng/ngày → `bookings` → `guest_access_tokens` → `outbox_messages`. |
| `POST /api/v1/requests` | Công khai + `Idempotency-Key (UUIDv4)` | Kiểm tra sức chứa, ngày và ma trận ca trực Mục 4.1 tại `clock_timestamp()`. Tạo `booking_requests (AWAITING_HOST)` + cấp `Scoped Token` (`REQUEST_READ`, `REQUEST_WITHDRAW`, `QUOTE_ACCEPT`). |
| `POST /api/v1/requests/{id}/quotes` | `PARTNER_OWNER`, `PARTNER_RECEPTION` *(đúng cơ sở)*, `OPS_AGENT`, `SHIFT_LEAD` | Kiểm sức chứa & giá mọi đêm; ghi `holds` + `manual_unit_commitments (HELD)` (nếu giữ tay) hoặc `held_units += 1` (nếu phân bổ); nếu đang có `Quote v1` thì khóa xong đêm mới mới chuyển `v1 → SUPERSEDED` và phát hành `Quote v2`. |
| `POST /api/v1/quotes/{id}/accept` | **Chỉ Khách** có `Scoped Token (QUOTE_ACCEPT)` + `Idempotency-Key (UUIDv4)` | Kiểm quyền trước khi tra `idempotency_records`. Khóa dòng mục tiêu, đọc `clock_timestamp()`, kiểm hạn `< LEAST(quote.expires_at, hold.expires_at)` và đúng `active_quote_id`; chuyển `HELD → CONFIRMED` (hoặc `held -= 1, confirmed += 1`), tạo `Booking`. |
| `POST /api/v1/bookings/{id}/amendments/propose` | Khách (`AMENDMENT_REQUEST`) hoặc Đối tác / `OPS_AGENT` | Kiểm sức chứa & giữ tạm `added_nights`; phát hành đề xuất sửa đơn (`PROPOSED`) kèm `delta_vnd` và hạn chấp thuận mà không làm mất quyền phòng các đêm hiện hữu. |
| `POST /api/v1/bookings/{id}/amendments/{aid}/accept` | **Chỉ Khách** có `Scoped Token (AMENDMENT_ACCEPT)` + `Idempotency-Key (UUIDv4)` | Khóa `booking` + `amendment` + `hold` mới, kiểm `clock_timestamp() < expires_at`, hoán đổi `added_nights` / `removed_nights` và nâng `amendment_revision` nguyên tử; nếu lỗi thì rollback giữ nguyên đơn cũ. |
| `GET /api/v1/requests/{id}` | Khách (`REQUEST_READ`) / Đối tác sở hữu / `OPS` | Trả trạng thái yêu cầu, phiên bản báo giá hiện hành (`Quote v(n)`), lịch sử chênh lệch nếu có `SUPERSEDED`, không lộ dữ liệu chéo đối tác. |
| `GET /api/v1/bookings/{code}/arrival-pass` | Khách (`BOOKING_READ_PASS`) / Đối tác sở hữu / `OPS` | Chỉ trả `200` khi đơn đã `CONFIRMED` (nếu mới `AWAITING_HOST` trả `409 PASS_NOT_AVAILABLE_UNTIL_CONFIRMED`). Trả gói dữ liệu VI/EN, `quote_version`, `amendment_revision`, `valid_until_ict` và sơ đồ SVG. |
| `PUT /api/v1/partner/calendar` | `PARTNER_OWNER`, `PARTNER_RECEPTION` *(giới hạn quyền)* | Khóa lạc quan theo `expected_version`; chặn giảm `allocated_units < confirmed_units + held_units`; tự cập nhật `diagnostic_reason_code`. |
| `GET /api/v1/ops/queue` & `POST /api/v1/ops/cases` | `OPS_AGENT`, `SHIFT_LEAD` | Quản lý hàng đợi SLA, gửi lại email lỗi từ `outbox_messages`, ghi nhận đề xuất đổi chỗ sự cố (tách rõ người đề xuất và người duyệt chi vượt trần). |

### 8.2. Bảng mã lỗi chuẩn hóa đồng nhất toàn hệ thống (API · State Matrix · UI VI/EN)

| Mã lỗi (`error.code`) | HTTP | Khi nào trả về | Thông điệp chuẩn VI / EN & Bước xử lý tiếp theo (`next_action`) |
|---|:---:|---|---|
| `INVENTORY_UNAVAILABLE` | `409` | Ít nhất 1 đêm trong kỳ hết phân bổ hoặc đóng bán sau khi lấy khóa kiểm tra. | **VI:** Phòng cho kỳ ngày đã chọn vừa hết chỗ ở mọi gói giá. Bạn chưa bị thu tiền — vui lòng đổi sang ngày còn phòng hoặc xem cơ sở khác.<br>**EN:** This room is now sold out across all rate plans for at least one selected night. You were not charged — please switch to available dates or view nearby stays.<br>`next_action`: `SWITCH_TO_AVAILABLE_DATES` |
| `HOLD_CONFLICT` | `409` | Chủ nhà / Ops cố giữ căn vật lý (`DV02-FAM-01`) cho đêm đang có cam kết `HELD` hoặc `CONFIRMED` của đơn khác. | **VI:** Căn phòng vật lý này đang được giữ hoặc đã xác nhận cho một đơn khác trong cùng đêm.<br>**EN:** This physical room unit is already held or confirmed for another booking on at least one overlapping night.<br>`next_action`: `SELECT_ANOTHER_UNIT_OR_DECLINE` |
| `QUOTE_SUPERSEDED` | `409` | Khách bấm đồng ý `Quote v1` trong khi hệ thống đã phát hành `Quote v2` mới hơn (`active_quote_id != quote.id`). | **VI:** Báo giá cũ (v1) đã được thay thế bằng Báo giá v2. Vui lòng xem chi tiết thay đổi và đồng ý trên Báo giá v2.<br>**EN:** Quote v1 has been superseded by Quote v2. Please review the updated breakdown and accept Quote v2.<br>`next_action`: `REVIEW_AND_ACCEPT_LATEST_QUOTE` |
| `PRICING_VERSION_CONFLICT` | `409` | Giá đêm hoặc lịch đối tác vừa thay đổi so với `pricing_fingerprint` / `expected_version` gửi lên. | **VI:** Bảng giá hoặc lịch tồn vừa được cập nhật. Hệ thống đã tải lại số tiền mới nhất để bạn kiểm tra.<br>**EN:** Rates or calendar versions were updated. Please review the refreshed figures before confirming.<br>`next_action`: `RELOAD_LATEST_PRICING_OR_CALENDAR` |
| `REQUEST_ALREADY_CONFIRMED` | `409` | Gửi lệnh chấp nhận với một `Idempotency-Key` khác cho yêu cầu đã thành `Booking`. | **VI:** Yêu cầu này đã được xác nhận trước đó (Mã đơn đính kèm) — không tạo đơn trùng.<br>**EN:** This request is already confirmed under the returned booking code — no duplicate booking was created.<br>`next_action`: `OPEN_EXISTING_ARRIVAL_PASS` |
| `QUOTE_EXPIRED` | `410` | `clock_timestamp() >= LEAST(quote.expires_at, hold.expires_at)` tại thời điểm sau khi lấy khóa. | **VI:** Thời hạn giữ phòng của báo giá đã kết thúc theo giờ hệ thống. Bấm "Yêu cầu kiểm tra lại" để ca trực xác minh lại với chủ nhà.<br>**EN:** The room hold expired before confirmation completed. Tap "Request re-verification" so our desk can re-check availability.<br>`next_action`: `REQUEST_REVERIFICATION` |
| `PRICE_MISSING` | `422` | Thiếu bản ghi `rate_days` ở ít nhất 1 đêm trong kỳ `[check_in, check_out)`. | **VI:** Chưa có giá niêm yết cho đêm [YYYY-MM-DD] nên không thể tính tổng trọn kỳ.<br>**EN:** Nightly rate is missing for [YYYY-MM-DD]; complete stay total cannot be calculated.<br>`next_action`: `CHOOSE_PRICED_DATES` |
| `CAPACITY_EXCEEDED` | `422` | Số người lớn hoặc tổng khách/trẻ em vượt giới hạn `max_adults` / `max_children` / `max_total_guests` của hạng phòng. | **VI:** Nhóm khách vượt sức chứa tối đa của hạng phòng này (Tối đa 2 người lớn + 1 trẻ dưới 12 tuổi).<br>**EN:** Guest party exceeds this room's verified capacity (Max 2 adults + 1 child under 12).<br>`next_action`: `ADJUST_PARTY_OR_REQUEST_MULTI_ROOM` |
| `INVALID_DATE_RANGE` | `422` | `check_out <= check_in` hoặc `check_in` thuộc ngày đã qua. | **VI:** Ngày trả phòng phải sau ngày nhận phòng ít nhất 1 đêm và không thuộc ngày đã qua.<br>**EN:** Check-out date must be at least 1 night after check-in and not in the past.<br>`next_action`: `FIX_SEARCH_DATES` |
| `OUTSIDE_OPERATING_HOURS` | `422` | Gửi yêu cầu thủ công nhận phòng ngay cùng đêm sau mốc cắt `21:15 ICT` hoặc khi ca trực đang đóng. | **VI:** Đã quá giờ nhận yêu cầu xác nhận thủ công cho lượt ở ngay đêm nay. Vui lòng chọn khách sạn "Xác nhận ngay" có trực đêm hoặc chọn ngày nhận từ ngày mai.<br>**EN:** Manual host confirmation is closed for tonight's check-in. Please choose an "Instant confirm" hotel with night reception or select a future check-in date.<br>`next_action`: `FILTER_INSTANT_OR_CHANGE_DATE` |
| `IDEMPOTENCY_PAYLOAD_MISMATCH` | `422` | Gửi lại cùng `Idempotency-Key` nhưng nội dung ngày/phòng/gói/khách khác lần gọi đầu. | **VI:** Khóa chống gửi lặp đã được dùng cho một nội dung yêu cầu khác.<br>**EN:** This Idempotency-Key was already used with different request parameters.<br>`next_action`: `GENERATE_NEW_IDEMPOTENCY_KEY` |
| `FORBIDDEN_CROSS_TENANT` / `FORBIDDEN_ROLE` | `403` | Vi phạm cô lập đối tác, thiếu scope token hoặc gọi thao tác không thuộc vai trò (như Ops gọi `accept` thay khách). | **VI:** Bạn không có quyền thực hiện thao tác này trên tài nguyên được yêu cầu.<br>**EN:** You do not have permission to perform this action on the requested resource.<br>`next_action`: `AUTHENTICATE_WITH_PROPER_SCOPE` |

---

## 9. Năm Kịch Bản Xử Lý & Ca Kiểm Thử PostgreSQL Hai Kết Nối Độc Lập

### 9.1. Đặt ngay nguyên tử & Hai khách tranh căn cuối qua hai gói giá (`B04` + Race)

**Pseudocode SQL một giao dịch chuẩn cho `POST /api/v1/bookings/instant`:**
```sql
BEGIN;
-- Bước 0: Sau khi xác thực/kiểm quyền trên tài nguyên đích, giành quyền xử lý khóa chống lặp NGAY TRONG GIAO DỊCH:
-- actor_fingerprint dùng 'guest_sess:<X-Guest-Session-Id>' (ổn định khi đổi Wi-Fi -> 4G, tách biệt 2 khách cùng IP) hoặc 'guest_req:<request_id>' / 'user:<user_id>'.
-- request_payload_sha256 băm JSON chuẩn hóa gồm cả method + target_resource_id trên URL + body.
-- Nếu dòng idempotency_records đã tồn tại bởi request đồng thời: SELECT ... FOR UPDATE chờ giao dịch kia COMMIT rồi đọc kết quả phát lại (token khách lưu mã hóa AES-256-GCM TTL 24h, che khỏi log/response_body_json).

-- Bước 1: Khóa FOR SHARE hạng phòng & bảng giá để chặn đối tác đổi selling_mode hoặc giá đêm giữa giao dịch
SELECT rt.selling_mode, rt.max_adults, rt.max_children, rt.max_total_guests
  INTO STRICT v_mode, v_max_a, v_max_c, v_max_tot
  FROM room_types rt WHERE rt.id = $room_type_id AND rt.status = 'PUBLISHED'
   FOR SHARE;

IF v_mode <> 'INSTANT_CONFIRM' THEN RAISE EXCEPTION 'INVALID_SELLING_MODE'; END IF;
-- Kiểm đủ cả 3 trần (chặn cả 1 người lớn + 2 trẻ khi max_children = 1):
IF $adults < 1 OR $adults > v_max_a
   OR cardinality($children_ages) > v_max_c
   OR ($adults + cardinality($children_ages)) > v_max_tot THEN
  RAISE EXCEPTION 'CAPACITY_EXCEEDED';
END IF;

-- Bước 1B: Kiểm tra & khóa FOR SHARE rate_days trước (thiếu bất kỳ đêm nào -> 422 PRICE_MISSING kèm danh sách ngày thiếu)
SELECT stay_date, price_vnd, version FROM rate_days
 WHERE rate_plan_id = $rate_plan_id AND stay_date >= $check_in_date AND stay_date < $check_out_date
 ORDER BY stay_date ASC FOR SHARE;
IF FOUND_ROWS <> ($check_out_date - $check_in_date) THEN
  RAISE EXCEPTION 'PRICE_MISSING';
END IF;

-- Bước 1C: Khóa FOR UPDATE inventory_days theo stay_date ASC (thiếu dòng tồn hoặc hết tồn khi đã có giá -> 409 INVENTORY_UNAVAILABLE)
SELECT stay_date, allocated_units, held_units, confirmed_units, stop_sell
  FROM inventory_days
 WHERE room_type_id = $room_type_id
   AND stay_date >= $check_in_date
   AND stay_date <  $check_out_date
 ORDER BY stay_date ASC
   FOR UPDATE;

IF FOUND_ROWS <> ($check_out_date - $check_in_date) THEN
  RAISE EXCEPTION 'INVENTORY_UNAVAILABLE';
END IF;

-- Đối chiếu tổng VND & pricing_fingerprint vừa tính với phiên bản giá khách gửi lên (nếu đối tác vừa đổi giá -> 409 PRICING_VERSION_CONFLICT)
-- Kiểm tra clock_timestamp() với late_checkin_cutoff nếu $check_in_date = current_date_ict

-- Bước 2: Tạo đầy đủ chuỗi bản ghi bất biến Request -> Quote v1 -> Inventory -> Booking -> Token -> Event -> Outbox
INSERT INTO booking_requests (id, request_code, property_id, room_type_id, rate_plan_id, check_in_date, check_out_date, adults, children_ages, status)
VALUES ($req_id, $req_code, $prop_id, $room_type_id, $rate_plan_id, $check_in_date, $check_out_date, $adults, $children_ages, 'ACCEPTED');

INSERT INTO quotes (id, booking_request_id, version, hold_id, mandatory_total_vnd, pay_at_property_vnd, payee_display_name, pricing_snapshot_json, policy_snapshot_json, status, expires_at)
VALUES ($quote_id, $req_id, 1, NULL, v_computed_total_vnd, v_computed_total_vnd, v_payee_name, v_pricing_json, v_policy_json, 'ACCEPTED', clock_timestamp());

-- CHÚ Ý B04: Mệnh đề WHERE giới hạn chính xác room_type_id và khoảng [check_in, check_out)
UPDATE inventory_days
   SET confirmed_units = confirmed_units + 1,
       version         = version + 1
 WHERE room_type_id = $room_type_id
   AND stay_date >= $check_in_date
   AND stay_date <  $check_out_date;
-- Assert GET DIAGNOSTICS v_updated_rows = ROW_COUNT; v_updated_rows == ($check_out_date - $check_in_date)

INSERT INTO bookings (id, booking_code, booking_request_id, property_id, room_type_id, active_quote_id, amendment_revision, status)
VALUES ($booking_id, $booking_code, $req_id, $prop_id, $room_type_id, $quote_id, 0, 'CONFIRMED');

INSERT INTO guest_access_tokens (...) VALUES (...);
INSERT INTO booking_events (...) VALUES (...);
INSERT INTO outbox_messages (...) VALUES (...);
INSERT INTO idempotency_records (..., status, http_status, response_body_json) VALUES (..., 'COMPLETED', 201, v_resp);
COMMIT;
```

**Bảng đối chiếu biến đổi dòng trước và sau khi Khách A thắng gói `BB` (`2.140.000 ₫`) còn Khách B thua gói `RO` (`1.900.000 ₫`):**

| Hạng phòng & Ngày (`stay_date`) | Trước khi tranh (`allocated / held / confirmed`) | Sau khi Tx A (`BB`) `COMMIT` & Tx B (`RO`) `ROLLBACK` | Kiểm chứng cô lập phạm vi (`B04`) |
|---|---|---|---|
| `RM-HG01-DLX` · `2026-12-17` *(Đêm liền trước)* | `3 / 0 / 1` (`version=4`) | `3 / 0 / 1` (`version=4`) | **Giữ nguyên 100%** (không bị cộng nhầm). |
| `RM-HG01-DLX` · `2026-12-18` *(Đêm tranh căn cuối)* | `3 / 0 / 2` (`version=8`) | **`3 / 0 / 3` (`version=9`)** | Cả `RO` và `BB` cùng hết tồn; Tx B nhận `409 INVENTORY_UNAVAILABLE`. |
| `RM-HG01-DLX` · `2026-12-19` *(Đêm thứ hai trong kỳ)* | `3 / 0 / 1` (`version=5`) | **`3 / 0 / 2` (`version=6`)** | Cộng đúng 1 suất của Tx A; Tx B rollback không để lại dấu vết. |
| `RM-HG01-DLX` · `2026-12-20` *(Ngày check-out)* | `3 / 0 / 1` (`version=2`) | `3 / 0 / 1` (`version=2`) | **Giữ nguyên 100%** (`stay_date < check_out`). |
| `RM-DV02-FAM` · `2026-12-18..19` *(Cơ sở khác)* | `0 / 0 / 0` | `0 / 0 / 0` | **Giữ nguyên 100%**. |

---

### 9.2. Khách đến muộn mất mạng dữ liệu và mất cả sóng thoại trên đèo (`U04` + Mục 4)

1. **Pha gửi lệnh chập chờn (Idempotency với UUIDv4 chuẩn):** Khách bấm chấp nhận báo giá với `Idempotency-Key: "c9a646d3-9c61-4cb7-bfcd-ee2522c8f633"` kèm `Scoped Token (QUOTE_ACCEPT)`. Mạng rớt sau khi server `COMMIT` đơn `HGB-261218-DV12`. Khi có mạng lại, trình duyệt gửi lại đúng khóa UUIDv4 và cùng payload → server kiểm tra `Scoped Token` hợp lệ trước, sau đó đọc `idempotency_records` phát lại nguyên vẹn mã `HGB-261218-DV12`, không đụng lại bảng `manual_unit_commitments`. Email nếu lỗi SMTP nằm ở `outbox_messages (FAILED_RETRYING)` để Ops bấm gửi lại độc lập.
2. **Pha di chuyển tối 22:15 mất sạch cả 4G lẫn sóng thoại GSM:** Trước khi rời vùng có sóng, khách đã tải tệp độc lập `HGB-261218-DV12-offline-pass.html` (hoặc mở lại từ Service Worker Cache). Phiếu hiển thị rõ mốc rẽ vật lý (Bãi đỗ Đầu Dốc Bản Cổ → 85m bê tông phẳng → cổng gỗ biển trắng *"Nhà Đá Bản Cổ"* có đèn vàng cổng phụ khi đã báo trước `20:30`), cộng điểm hẹn dự phòng có Wi-Fi/điện thoại cố định cách `180m` (nhà số 02 đầu đường bê tông) trong trường hợp mất sạch sóng di động không gọi được điện thoại. Hệ thống không tự động đánh `NO_SHOW` trong đêm.

---

### 9.3. Báo giá `v2` hợp lệ sức chứa và Đổi lịch giữ nguyên đơn cũ nếu thất bại (`B05`)

1. **Trường hợp 3A — Đổi từ `Quote v1` sang `Quote v2` tại `MOCK-DV-02` (`RM-DV02-FAM`, tối đa `2 NL + 1 TE`):**
   - Yêu cầu gốc `REQ-261218-DV04` cho kỳ `18–20/12` với **2 người lớn (`2 NL, 0 TE`)** → Chủ nhà giữ căn `'DV02-FAM-01'` và phát hành **`Quote v1` = `1.800.000 ₫`** (`800k + 1.000k`, hạn `15:30 ICT`).
   - *Nhánh từ chối quá sức chứa:* Nếu khách xin đổi thành **3 người lớn (`3 NL`)** hoặc **2 người lớn + 2 trẻ em**, API từ chối ngay với `422 CAPACITY_EXCEEDED` — giữ nguyên `Quote v1`.
   - *Nhánh cập nhật hợp lệ (`Quote v2`):* Khách báo đi thêm **1 trẻ 7 tuổi (`2 NL + 1 TE` — đúng sức chứa `2+1`, phụ thu bắt buộc `+100.000 ₫`)** và xin **nhận phòng sớm lúc 11:00 (`+150.000 ₫` phí bắt buộc thỏa thuận)**. Hệ thống giữ nguyên khóa `'DV02-FAM-01'` cho 2 đêm `18/12, 19/12`, chuyển `Quote v1 → SUPERSEDED`, phát hành **`Quote v2` = `2.050.000 ₫`** (hạn `16:30 ICT`) và gán `active_quote_id = v2`.
   - Nếu khách bấm nút xác nhận từ email cũ của `Quote v1`, API trả **`409 QUOTE_SUPERSEDED`** kèm bảng đối chiếu `v1 (1.800.000 ₫)` → `v2 (2.050.000 ₫)` để khách đồng ý trực tiếp trên `v2` → sinh mã đơn **`HGB-261218-DV12` (`2.050.000 ₫`, `Quote v2`)**.
2. **Trường hợp 3B — Đổi lịch đơn đã xác nhận (`Booking HGB-261217-HG05`: `17–19/12` = `1.600.000 ₫` xin dời sang `18–20/12` = `1.900.000 ₫`):**
   - Tập đêm cũ `O = {17/12, 18/12}`; tập đêm mới `N = {18/12, 19/12}` → Đêm giữ nguyên `O ∩ N = {18/12}`, đêm cần xin thêm `added = N \ O = {19/12}`, đêm sẽ nhả khi thành công `removed = O \ N = {17/12}`.
   - Khi `PROPOSE_AMEND`: chỉ tạo `Hold` tạm trên đêm `19/12` (`held_units += 1`); đêm `17/12` và `18/12` của đơn gốc **không hề bị nhả**.
   - Nếu khách không bấm `ACCEPT_AMEND` kịp hạn hoặc đêm `19/12` không còn tồn lúc lấy khóa: giao dịch sửa `ROLLBACK` / hủy `Hold` tạm của `19/12`, còn đơn gốc `HGB-261217-HG05` vẫn ở `CONFIRMED` với nguyên vẹn hai đêm `17/12, 18/12` và giá `1.600.000 ₫`.

---

### 9.4. Kế hoạch kiểm thử PostgreSQL hai kết nối cho Giữ thủ công ở `allocated_units = 0` (`B01` — Chờ chạy ở Gói 02A)

```sql
-- Trạng thái đầu vào: RM-DV02-FAM có inventory_days.allocated_units = 0, held_units = 0, confirmed_units = 0;
-- physical_rooms có unit_code = 'DV02-FAM-01' (id = $u1).

-- [CA TEST B01-A: Giữ tay & Khách chấp nhận thành công khi allocated_units = 0]
-- Phiên Ops: tạo Hold H1 (MANUAL_HOST_COMMITMENT) cho 18/12 & 19/12 -> manual_unit_commitments có 2 dòng state='HELD'.
-- Phiên Khách: gọi POST /quotes/{q1}/accept -> holds.status='CONSUMED', manual_unit_commitments.state='CONFIRMED',
-- inventory_days vẫn là (0, 0, 0) -> KHÔNG vi phạm chk_alloc_non_neg hay chk_alloc_cap!

-- [CA TEST B01-B: Hai phiên Ops đồng thời giữ chồng đêm 19/12 trên cùng căn 'DV02-FAM-01']
-- Conn 1 (Đơn REQ-A: 18/12..20/12): BEGIN; INSERT holds H_A;
--   INSERT INTO manual_unit_commitments (physical_room_id, stay_date, hold_id, state)
--   VALUES ($u1, '2026-12-18', H_A, 'HELD'), ($u1, '2026-12-19', H_A, 'HELD'); -- Giữ khóa index trên (u1, 18/12) & (u1, 19/12)
-- Conn 2 (Đơn REQ-B: 19/12..21/12): BEGIN; INSERT holds H_B;
--   INSERT INTO manual_unit_commitments (physical_room_id, stay_date, hold_id, state)
--   VALUES ($u1, '2026-12-19', H_B, 'HELD'), ($u1, '2026-12-20', H_B, 'HELD'); -- Bị BLOCK trên index uq_active_manual_unit_night tại đêm 19/12
-- Conn 1: COMMIT; -> Thành công (201 Created Quote cho REQ-A).
-- Conn 2: Nhận ngay SQLSTATE '23505' (unique_violation trên uq_active_manual_unit_night) -> ROLLBACK -> Trả 409 HOLD_CONFLICT!
```

---

### 9.5. Kế hoạch kiểm thử PostgreSQL hai kết nối cho Hết hạn khi chờ khóa bằng `clock_timestamp()` (`B02` — Chờ chạy ở Gói 02A)

```sql
-- Trạng thái đầu vào: Quote Q1 và Hold H1 có expires_at = '2026-12-07 17:00:00.000+07'.

-- Lúc 16:59:59.500+07 — Conn 1 (Worker hoặc Phiên kiểm tra cố ý giữ khóa):
BEGIN;
SELECT id FROM booking_requests WHERE id = $req_id FOR UPDATE;
SELECT id FROM quotes WHERE id = $q1_id FOR UPDATE;
SELECT id FROM holds  WHERE id = $h1_id FOR UPDATE;
-- Conn 1 giữ khóa và ngủ 800ms (tới 17:00:00.300+07) bằng PERFORM pg_sleep(0.8);

-- Lúc 16:59:59.700+07 — Conn 2 (Khách bấm Accept trước 17:00 nhưng phải chờ khóa):
BEGIN;
-- Lưu ý: Tại đây NOW() của Conn 2 đã cố định ở '16:59:59.700+07' (< 17:00:00)!
SELECT id FROM booking_requests WHERE id = $req_id FOR UPDATE; -- Bị BLOCK chờ Conn 1!

-- Lúc 17:00:00.300+07 — Conn 1 nhả khóa (ROLLBACK; giả sử chưa chạy sweeper để test riêng nhánh kiểm hạn của Conn 2):
-- Lúc 17:00:00.302+07 — Conn 2 lấy được khóa trên request, quote, hold:
SELECT clock_timestamp() INTO v_decision_ts; -- v_decision_ts = '17:00:00.302+07'
-- Kiểm tra: v_decision_ts < LEAST(quote.expires_at, hold.expires_at)
-- => '17:00:00.302+07' < '17:00:00.000+07' là FALSE! (Cũng FALSE nếu đúng bằng '17:00:00.000+07')
-- CHỐT GÓI 02A: Conn 2 thực hiện giao dịch bền vững cập nhật holds -> RELEASED_EXPIRED (WHERE status='ACTIVE'),
-- quotes -> EXPIRED, booking_requests -> REVERIFY_REQUIRED, nhả đúng sổ tồn, ghi 1 booking_event + 1 outbox_message,
-- COMMIT bền vững rồi mới trả HTTP 410 QUOTE_EXPIRED. Worker Sweeper đến sau thấy hold != 'ACTIVE' thì kết thúc ngay (0 lần nhả trùng).
-- Với Sweeper khi có Quote v2: Sweeper chỉ nhả hold khi quote đang xét là active_quote_id và hold.expires_at <= clock_timestamp(), tuyệt đối không nhả căn mà Quote v2 đang giữ!
```

### 9.6. Bảng ánh xạ Mã đơn mẫu duy nhất xuyên suốt Hành trình — Phiếu — Sổ đối soát (Giải quyết Mục 3.4)

| Mã đơn / Mã định danh | Vai trò & Kịch bản sử dụng | Cơ sở & Hạng / Gói | Tổng VND & Cấu phần cố định xuyên suốt |
|---|---|---|---|
| **`HGB-261218-HG01`** | Hành trình chuẩn Đặt ngay gói `BB` (UI & API) | `MOCK-HG-01` · `RM-HG01-DLX` · `BB` (`18–20/12`, `2 NL + 1 trẻ 7t`) | **`2.140.000 ₫`** (`920k + 1.120k + 100k` phụ thu trẻ 7 tuổi) |
| **`HGB-261218-HG02`** | Seed đối soát **`FIN-FIX-01`** (`AT-10`) | `MOCK-HG-01` · `RM-HG01-DLX` · `RO` (`18–20/12`, `2 NL + 1 trẻ 7t`) | **`1.900.000 ₫`** (`1.800k` phòng + `100k` phụ thu bắt buộc → Căn cứ phí `1.900k`, hoa hồng 12% = `228.000 ₫`, đã thu `200k`, còn `28.000 ₫`) |
| **`HGB-261218-DV08`** | Seed đối soát **`FIN-FIX-02`** (`AT-10`) | `MOCK-DV-02` · `RM-DV02-FAM` · `STD` (`18–20/12`, `2 NL` + ăn tối tùy chọn `100k`) | **`1.900.000 ₫`** tổng thu tại nhà (gồm `1.800k` phòng + `100k` ăn tối loại trừ → Căn cứ phí `1.800k`, hoa hồng 12% = `216.000 ₫`, đã thu `200k`, còn `16.000 ₫`) |
| **`HGB-261218-DV12`** | Hành trình chuẩn Chấp nhận `Quote v2` | `MOCK-DV-02` · `RM-DV02-FAM` · `Quote v2` (`18–20/12`, `2 NL + 1 trẻ 7t + Nhận sớm 11:00`) | **`2.050.000 ₫`** (`800k + 1.000k + 100k` trẻ 7 tuổi + `150k` nhận sớm) |
| **`HGB-261217-HG05`** | Seed kiểm thử Đổi lịch đơn (`AT-07`) | `MOCK-HG-01` · `RM-HG01-DLX` · `RO` (`17–19/12`, `2 NL + 1 trẻ 7t`) | **`1.600.000 ₫`** (`700k + 800k + 100k`; khi đổi thành công sang `18–20/12` lên Rev 1 = `1.900.000 ₫`) |
| **`HGB-261211-HG03 / 04 / 06`** | Seed 3 mức thực thu No-show **`FIN-FIX-03A/B/C`** | `MOCK-HG-01` · `RM-HG01-DLX` · `RO` (Phí quy định 1 đêm `800.000 ₫`) | Thực thu `0 ₫` → phí `0 ₫`; Thực thu `400.000 ₫` → phí `48.000 ₫`; Thực thu `800.000 ₫` → phí `96.000 ₫` |
| **`HGB-261212-HG07`** / **`PARTNER-ONLY-DV99`** | Seed hủy đúng hạn (`FIN-FIX-04`) & Lệch 1 sổ (`FIN-FIX-05`) | Hủy trước hạn miễn phí (`0 ₫`) / Đơn chỉ có ở sổ chủ nhà Đồng Văn | `0 ₫` hoa hồng / Cảnh báo `UNMATCHED_PARTNER_ONLY` |

---

## 10. Bộ Ca Nghiệm Thu Mục 12 (Cập Nhật Tách Fixture Hoa Hồng `F01` & Ranh Giới Pha Mở Rộng)

### 10.1. Mười một ca nghiệm thu phạm vi Pilot (`AT-01` → `AT-11`) và một cổng mở rộng (`AT-12`)

*(Lưu ý trạng thái thực thi tại thời điểm bàn giao RC2: Các phép thử giao diện và logic client đã được chạy kiểm chứng trên trình duyệt thật trong [qa_rc2_report.md](./qa_rc2_report.md); toàn bộ phép thử trên PostgreSQL/Worker/SMTP thật ghi nhận trạng thái **`CHƯA CHẠY — Chờ Chủ dự án duyệt mở Gói 02A`**).*

| Mã ca | Kịch bản & Bộ dữ liệu chuẩn RC2 | Tiêu chí đạt bắt buộc khi nghiệm thu Gói 02A |
|---|---|---|
| **AT-01** | **Giá theo thành phần khách & bất biến ngôn ngữ/múi giờ:** Kỳ `18–20/12` (T6 `800k` + T7 `1.000k`): `2 NL` → `RO = 1.800.000 ₫`, `BB = 2.040.000 ₫`; thêm `1 trẻ 7 tuổi (+100k)` → `RO = 1.900.000 ₫`, `BB = 2.140.000 ₫`. | Khớp tuyệt đối ở Tìm kiếm, So sánh phòng, Báo giá, Phiếu đến nơi và Bảng kê trên cả `VI` & `EN` và ở các múi giờ máy khách `UTC+7`, `UTC+0`, `UTC-8`. |
| **AT-02** | **Thiếu giá 1 đêm & Quá sức chứa:** Hỏi kỳ `25–27/12` (đêm `26/12` trống giá); hoặc chọn nhóm `3 NL` / `2 NL + 2 TE` vào phòng giới hạn `2 NL + 1 TE`. | Trả `422 PRICE_MISSING` chỉ rõ đêm `2026-12-26` (ô lịch đối tác báo *"Thiếu giá đêm Thứ Bảy"*); trả `422 CAPACITY_EXCEEDED` giải thích rõ giới hạn phòng; chặn đặt ở cả hai trường hợp. |
| **AT-03** | **Hai kết nối tranh căn phân bổ cuối (`RO` vs `BB`) & Cô lập ngày lân cận (`B04`):** `RM-HG01-DLX` đêm `18/12` còn `1` căn cuối (`allocated=3, confirmed=2`). | 20 vòng lặp 2 kết nối PostgreSQL: đúng `1` đơn `CONFIRMED` mỗi vòng, bên thua nhận `409 INVENTORY_UNAVAILABLE`, đêm `17/12` và `20/12` không đổi `confirmed_units`, tạo đủ `booking_requests` + `quotes` + `bookings`. |
| **AT-04** | **Chờ khóa qua mốc hết hạn (`B02`) & Bấm từ email báo giá cũ (`B05`):** Ca 2 kết nối Mục 9.5 tại mốc `17:00:00.000`; và bấm `Quote v1 (1.800.000 ₫)` sau khi đã có `Quote v2 (2.050.000 ₫)`. | Dùng `clock_timestamp()` sau khóa từ chối đúng `410 QUOTE_EXPIRED` (kể cả khi `== expires_at`), nhả `Hold` đúng 1 lần; bấm `v1` nhận `409 QUOTE_SUPERSEDED` và chỉ xác nhận sau khi khách đồng ý `v2`. |
| **AT-05** | **Quyền trước khi phát lại Idempotency (`B03`) & Outbox Email lỗi:** Gửi lại cùng UUIDv4 + cùng payload sau mất mạng; gửi cùng UUIDv4 + khác payload; gửi cùng UUIDv4 nhưng không có token quyền; gửi 2 UUIDv4 khác nhau cho cùng `Quote`. | Không quyền → `401/403` ngay; khác payload → `422 IDEMPOTENCY_PAYLOAD_MISMATCH`; cùng payload → trả lại đúng mã `HGB-*` không trừ tồn lần 2; 2 UUIDv4 khác nhau → 1 `CONFIRMED`, 1 `409 REQUEST_ALREADY_CONFIRMED`. Email lỗi retry từ `Outbox`. |
| **AT-06** | **Giữ thủ công ở `allocated_units = 0` & Chồng đêm căn vật lý (`B01`):** Chạy 2 ca Mục 9.4 trên căn `'DV02-FAM-01'`. | Đơn hợp lệ chuyển `HELD → CONFIRMED` mà `inventory_days` vẫn `(0,0,0)`; hai cam kết chồng đêm `19/12` chỉ 1 bên thành công, bên kia nhận `409 HOLD_CONFLICT`; hết hạn gửi nhắc chủ nhà nhả sổ giấy. |
| **AT-07** | **Xung đột sửa lịch đối tác & Đổi lịch khách thất bại giữ nguyên đơn cũ (`B05`):** Hai lễ tân sửa chồng `expected_version`; đơn `17–19/12 (1.600.000 ₫)` xin đổi sang `18–20/12` khi đêm `19/12` hết chỗ. | Chặn ghi đè lịch cũ (`409 PRICING_VERSION_CONFLICT`) và chặn giảm phân bổ dưới cam kết (`409 HOLD_EXCEEDED_ALLOCATION`); đơn `17–19/12` giữ nguyên mã, giá `1.600.000 ₫` và quyền phòng 2 đêm cũ; Ops không thể gọi `accept` thay khách (`403`). |
| **AT-08** | **Cô lập Tenant, che PII log & Phục hồi sao lưu an toàn:** Đối tác A truy cập đơn B; lễ tân mở bảng kê hoa hồng; kiểm tra log và restore bản sao lưu. | Toàn bộ truy cập vượt quyền nhận `403`; log `0` dòng lộ SĐT/email/token; DB khôi phục bảo toàn `booking_events` và tự động khóa kênh gửi mail ra khách thật. |
| **AT-09** | **Kiểm chứng thực tế Phiếu ngoại tuyến ở `360px`/`390px` & Mất sạch cả 4G lẫn sóng thoại (`U01`, `U04`, `U06`):** Tắt mạng thật, đóng và mở lại phiếu đã xác nhận; đối chứng trạng thái `REQ-*` chưa giữ phòng; diễn tập đổi chỗ sự cố. | `scrollWidth <= 360px`; đọc đủ mã đơn khớp gói vừa đặt, phiên bản `Quote`, số tiền còn trả, sơ đồ rẽ và điểm hẹn dự phòng không cần gọi điện; trạng thái `REQ-*` không hiện phiếu nhận phòng; hồ sơ đổi chỗ lưu sự đồng ý của khách. |
| **AT-10** | **Đối soát Hoa hồng tách 2 Fixture `1.900.000 ₫` & 3 ca No-show (`F01`, tách mã Mục 3.4):**<br>• **`FIN-FIX-01` (`HGB-261218-HG02`):** Phòng `1.800.000 ₫` + phụ thu trẻ em bắt buộc `100.000 ₫` → Căn cứ phí `1.900.000 ₫` → Hoa hồng 12% = **`228.000 ₫`**, thu `200.000 ₫`, treo phải thu **`28.000 ₫`** *(tách biệt với `HGB-261218-HG01` gói BB `2.140.000 ₫`)*.<br>• **`FIN-FIX-02` (`HGB-261218-DV08`):** Phòng `1.800.000 ₫` + bữa tối trẻ em tùy chọn `100.000 ₫` (loại trừ) → Căn cứ phí `1.800.000 ₫` → Hoa hồng 12% = **`216.000 ₫`**, thu `200.000 ₫`, treo phải thu **`16.000 ₫`**.<br>• **`FIN-FIX-03A/B/C` (`HGB-261211-HG03/04/06`, No-show xác minh, phí quy định `800.000 ₫`):** Thực thu `0 ₫` → phí sàn `0 ₫`; thực thu `400.000 ₫` → phí sàn `48.000 ₫`; thực thu `800.000 ₫` → phí sàn `96.000 ₫`.<br>• 1 đơn hủy trong hạn (`HGB-261212-HG07`, `0 ₫`) + 1 đơn chỉ xuất hiện ở sổ đối tác (`PARTNER-ONLY-DV99`). | Bảng kê tách đúng từng dòng, phát hiện đơn lệch 1 sổ, chạy lại không nhân đôi công nợ, tra cứu 1 mã từ phiếu đến bảng kê luôn quay về cùng đơn & bản chụp giá. |
| **AT-11** | **Năm mốc giờ ca trực & Khóa đơn cùng đêm (`U03` + Mục 4):** Thử `06:59`, `07:00`, `21:14`, `21:15`, `22:20` ngày `18/12` (cả khi có và không có người trực) với ngày nhận `18/12` vs `19/12`. | `06:59` hẹn `08:30 hôm nay (18/12)`; `21:15` và `22:20` khóa chặt yêu cầu cùng đêm `18/12` ở cả nút UI và bộ xử lý (`OUTSIDE_OPERATING_HOURS`), còn ngày `19/12` hiện rõ hẹn `08:30 ngày 19/12/2026`. |
| **AT-12** | **[CỔNG PHA MỞ RỘNG — Chưa thuộc phạm vi chặn Pilot `PROPERTY_COLLECT`]:** Tích hợp PMS ngoài hoặc cổng thanh toán thu cọc (webhook trùng/cũ/lệch tiền/ngoại tệ/tiền về sau khi hết `Hold`). | Chỉ thực thi và nghiệm thu trước khi Chủ dự án quyết định mở thu cọc hoặc nối Channel Manager ở giai đoạn sau. |

---

## Phụ lục A — Phân Ranh Tham Số Diễn Tập Kỹ Thuật (RC2) và Danh Mục Chờ Chủ Dự Án Phê Duyệt

| Hạng mục quyết định | Giá trị tham số mẫu đang dùng trong RC2 / Gói 02A Sandbox | Quyết định & Bằng chứng bắt buộc Chủ dự án chốt trước Vận hành thật |
|---|---|---|
| **1. Duyệt kỹ thuật Gói RC2 để mở Gói 02A** | Kiến trúc 3 cổng, Dual-Ledger (`B01`), `clock_timestamp()` (`B02`), Auth+Idempotency (`B03`), Đặt ngay nguyên tử (`B04`), Quote v2 & Đổi lịch an toàn (`B05`), Fixture đối soát (`F01`) và cấu trúc thông tin VI/EN trên 2 nguyên mẫu HTML. | **Chủ dự án ký duyệt kỹ thuật RC2** để cho phép khởi tạo repo sandbox, PostgreSQL migrations, worker/email giả và chạy bộ test tích hợp Gói 02A *(chưa mở bán hay thu tiền thật)*. |
| **2. Lịch ca trực & Mốc cắt nhận đơn thật** | Tham số mẫu: Ca trực `07:00–22:00 ICT`, ngừng nhận yêu cầu thủ công cùng đêm lúc `21:15`, mốc khách báo đến muộn `20:30`, trần giữ thử tối `21:30`. | Lịch phân ca có tên nhân sự thật và người thay ca tại cả Hà Giang & Đồng Văn; chốt cam kết thời gian phản hồi (bao gồm cả trả lời hết phòng). |
| **3. Mô hình thu tiền, Thuế & Thủ tục TMĐT** | Giả lập `PROPERTY_COLLECT` bằng VND nguyên, tỷ lệ hoa hồng mẫu `12%`, chu kỳ bảng kê Thứ Hai – Thứ Sáu. | Kế toán chốt căn cứ tính hoa hồng, bên xuất hóa đơn/chứng từ điện tử (NĐ 117/2025, NĐ 68/2026, NĐ 254/2026); Tư vấn pháp lý xác nhận bằng văn bản phân loại nền tảng và hoàn tất thủ tục theo Luật TMĐT 122/2025/QH15 & NĐ 248/2026/NĐ-CP. |
| **4. Thẩm quyền đổi chỗ & Trần bù chênh lệch** | Mặc định kỹ thuật khi chưa ủy quyền: Trần tự chi của Trưởng ca = **`0 ₫`** (Trưởng ca chỉ đề xuất phương án trên `Ops Console` và chuyển cấp duyệt chi); phân loại rõ `PARTNER_FAULT` và `PLATFORM_RESERVE`. | Chủ dự án & Kế toán chốt bằng văn bản: (a) **Trần bù chênh lệch tối đa cho 1 sự cố**, (b) **Tổng ngân sách dự phòng thực tế cả kỳ Pilot**, (c) **Người duyệt khi vượt trần**, và điều khoản chế tài trong hợp đồng đối tác. |
| **5. Tên miền, Thương hiệu & Hồ sơ thực địa** | Nhãn làm việc `Hà Giang Booking`, toàn bộ dữ liệu đối tác gắn cờ `[GIẢ LẬP / MOCK]` bằng cả VI và EN. | Xác minh quyền kiểm soát tên miền chính thức trước khi in QR; bổ nhiệm Quản lý nguồn cung từng cụm, Trưởng ca, Kế toán; thay thế 100% hồ sơ mẫu bằng biên bản kiểm tra thực địa & giấy phép thật trước khi bật `PUBLISHED`. |

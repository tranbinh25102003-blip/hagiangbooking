# Báo Cáo Tổng Nghiệm Thu Kỹ Thuật Gói 02A.1 — Hà Giang Booking v3.0

**Ngày trình duyệt:** `07/12/2026` · **Phiên bản gói:** `v3.0.1-02a1` · **Cổng dừng:** **TRÌNH CHỦ DỰ ÁN ĐÓNG CỔNG KỸ THUẬT SANDBOX 02A.1 (CHƯA TRIỂN KHAI STAGING THỰC ĐỊA HOẶC MỞ BÁN)**.  
**Môi trường chuẩn hóa:** `PostgreSQL 16.16 (64-bit, TimeZone = Asia/Ho_Chi_Minh)` · `Node.js v24.22.1` · `Google Chrome Headless CDP 158 (Khung nhìn di động giả lập 360×800, 360×820, 390×844 @ 2x DPR)` · `VND nguyên` · `Hộp thư thử @sandbox.local` · `Trần tự chi SHIFT_LEAD = 0 ₫`.  
**Lưu ý tách mã định danh phát hành (Mục 4A):** Để tránh nghịch lý tệp báo cáo tự tham chiếu mã băm của commit chứa chính nó, mã `source_commit_sha`, `manifest_sha256`, `git_bundle_sha256` và `clean_repro_run_id` được ghi tách biệt tại biên bản phát hành ngoài cây commit (`RELEASE_RECORD_02A1.json`), còn mọi tệp bên trong gói khớp byte tuyệt đối với [SHA256SUMS.txt](./SHA256SUMS.txt).

---

## 1. Bảng Đối Chiếu 6 Tiêu Chí Đóng Gói 02A.1 (Theo Mục 5 Phiếu Giao Việc)

| Hạng mục Mục 5 | Trạng thái QA | Kết quả đối chiếu thực tế & Liên kết bằng chứng tương đối (Mở trực tiếp sau giải nén) |
|---|:---:|---|
| **1. Toàn vẹn gói bàn giao** | **`PASS`** | • Đã truy xuất cả 2 bản báo cáo vòng 02A (`3c5ff02b...` trong checkout và `bf34d07d...` bản gửi UI), xuất unified diff và giải trình 5 khối khác biệt (0 sai khác số liệu test) tại [DISCREPANCY_AND_RELEASE_AUDIT_02A1.md](./DISCREPANCY_AND_RELEASE_AUDIT_02A1.md) và [report_02a_checkout_vs_sent.diff](./evidence/round1-02a-678abc8/report_02a_checkout_vs_sent.diff).<br>• Giữ nguyên toàn bộ bằng chứng vòng 1 tại [evidence/round1-02a-678abc8/](./evidence/round1-02a-678abc8/).<br>• Khóa chuẩn LF bằng [.gitattributes](./.gitattributes); sinh [SHA256SUMS.txt](./SHA256SUMS.txt) theo byte thô **sau lần chỉnh sửa tệp cuối cùng**; kiểm chứng bằng [scripts/verify-sha256sums.mjs](./scripts/verify-sha256sums.mjs) đạt `0` lệch, `0` thiếu trước khi chạy test trên bản clone sạch từ `hgb-package-02a1.bundle`. |
| **2. Tái lập trên checkout sạch** | **`PASS`** | • Đã `git clone` từ `hgb-package-02a1.bundle` sang thư mục sạch mới, kiểm `verify-sha256sums.mjs` đạt `100%`, chạy `db:migrate` từ DB rỗng, `db:seed` 2 lần liên tiếp và `npm run qa:repro-clean` lưu kết quả chạy mới sang thư mục riêng (xem biên bản `RELEASE_RECORD_02A1.json`).<br>• Bộ ca backend đạt **`11/11 PASS`**, `AT-03` đủ **`20/20` vòng** trên 2 kết nối PostgreSQL 16 độc lập (`10 BB`, `10 RO`), `AT-12` giữ **`DEFERRED`**: [02a1_backend_results.json](./evidence/02a1_backend_results.json) và [02a1_junit.xml](./evidence/02a1_junit.xml). |
| **3. Khôi phục sổ tay Đồng Văn có dữ liệu** | **`PASS`** | • Trước khi sao lưu ở `AT-08`, tạo đủ 3 trạng thái trên căn vật lý `DV02-FAM-01` của `MOCK-DV-02`: `CONFIRMED` (`2` đêm `18–19/12`, mã `HGB-261218-DV12`), `RELEASED` (`2` đêm `20–21/12`), và `HELD` còn hạn (`3` đêm: `22–23/12` TTL `1800s` + `24/12` TTL `2.2s`).<br>• Sau khi restore sang DB riêng `hgb_restore_verify`: **`manual_ledger_diff_row_count = 0`**, bộ đếm phân bổ Đồng Văn giữ nguyên **`0 / 0 / 0`**, sổ phân bổ Hà Giang khớp `155 / 0 / 36`, hộp thư vẫn khóa cứng `@sandbox.local` (`23514`).<br>• Gọi API trực tiếp trên DB vừa phục hồi: giữ chồng đêm `19/12` trả **`409 HOLD_CONFLICT`**; giữ lại đêm đã nhả `20–22/12` trả **`201`**; chấp thuận hold `22–24/12` trả **`201 CONFIRMED`**; hold `24/12` hết hạn trả **`410 QUOTE_EXPIRED`** và chỉ ghi đúng **`1`** sự kiện nhả: [02a1_dong_van_restore_audit.json](./evidence/02a1_dong_van_restore_audit.json). |
| **4. Quy tắc kỳ đối soát `W50` / `W51`** | **`PASS`** | • Giải trình rõ vòng 1 dùng cửa sổ gộp 14 ngày theo `check_in_date`, còn `02A.1` chuẩn hóa theo **tuần ISO-8601 tại múi giờ `Asia/Ho_Chi_Minh` (`[Thứ Hai 00:00:00+07, Thứ Hai kế 00:00:00+07)`) tính trên thời điểm ghi nhận sự kiện kết thúc (`completed_at` / `no_show_verified_at` / `cancelled_at`)** kèm chỉ mục duy nhất `uq_statement_line_single_booking` (tối đa `1` dòng thu phí/đơn).<br>• Chạy 2 kỳ liền kề `2026-W50` (`07–13/12`) và `2026-W51` (`14–20/12`), kiểm đơn biên `2026-12-13T23:59:59+07:00` (`W50`) vs `2026-12-14T00:00:00+07:00` (`2026-12-13T17:00:00Z` UTC → vẫn tách đúng sang `W51`!), đơn lệch sổ `PARTNER-ONLY-DV99` và chạy lặp 2 lần không nhân đôi công nợ (`duplicate_booking_fee_lines_count = 0`): [02a1_reconciliation_dump.json](./evidence/02a1_reconciliation_dump.json). |
| **5. Xuyên suốt UI → HTTP → PostgreSQL → Phiếu** | **`PASS` *(Trình duyệt giả lập)***<br>**`DEFERRED` *(Máy vật lý)*** | • Hai phiên trình duyệt Chrome cô lập (`BrowserContext A` & `B`) gắn mã tương quan không chứa PII (`corr-02a1-hg-session-a`, `corr-02a1-dv-session-b`) gọi trực tiếp `/api/v1/*` trên dữ liệu seed.<br>• Truy vấn DB theo đúng mã đơn động nhận từ phản hồi HTTP: Hà Giang `BB` `2+1` = `HGB-261218-HG01` (`2.140.000 ₫`, `2` đêm, trừ tồn đúng `1` lần kể cả sau lỗi gián đoạn trước commit `503` và lỗi rớt phản hồi sau commit `ERR_EMPTY_RESPONSE` được gửi lại cùng khóa!); Đồng Văn = `REQ-*` (ẩn phiếu, API trả `409`) → chặn `Quote v1` (`409 QUOTE_SUPERSEDED`) → duyệt `Quote v2` = `HGB-261218-DV12` (`2.050.000 ₫`) → ngắt mạng tải lại ngoại tuyến → xóa phiếu trên thiết bị.<br>• Đính kèm HAR đã lọc bí mật, trace tương quan và log tương phản `18/18` cặp: [02a1_ui_to_db_trace.json](./evidence/02a1_ui_to_db_trace.json), [02a1_ui_to_db_sanitized.har.json](./evidence/02a1_ui_to_db_sanitized.har.json), [02a1_contrast_18_pairs.json](./evidence/02a1_contrast_18_pairs.json).<br>• Kiểm thử iPhone/Android vật lý được lập phiếu sẵn tại [STAGING_READINESS_AND_AT09_PHYSICAL_RUNBOOK.md](./STAGING_READINESS_AND_AT09_PHYSICAL_RUNBOOK.md), giữ `DEFERRED` chờ Chủ dự án mở Staging. |
| **6. Kết luận bàn giao & Cổng dừng** | **`PASS`** | • Toàn bộ các phép kiểm sandbox có trạng thái tường minh (`PASS` / `DEFERRED`, `0 FAIL`, `0 NOT RUN`), liên kết tương đối `./...` mở được ngay sau giải nén. Dừng đúng tại cổng trình duyệt `02A.1`. |

---

## 2. Chi Tiết Kết Quả Bốn Nhiệm Vụ Trọng Tâm Tại Mục 4

### 2.1. Nhiệm vụ 4B — Phục hồi sổ tay Homestay Đồng Văn ở đủ 3 trạng thái & Kiểm chứng hành vi sau Restore

Chi tiết danh sách bản ghi trước và sau phục hồi nằm trong [evidence/02a1_dong_van_restore_audit.json](./evidence/02a1_dong_van_restore_audit.json):

| Cơ sở & Căn vật lý | Đêm lưu trú (`stay_date`) | Trạng thái trước & sau Restore | Mã đơn / Trạng thái Hold | Kiểm chứng hành vi qua HTTP API trực tiếp trên DB `hgb_restore_verify` |
|---|---|:---:|---|---|
| `MOCK-DV-02` · `DV02-FAM-01` | `2026-12-18`, `2026-12-19` | **`CONFIRMED`** (`2` dòng, khớp `1:1`) | `HGB-261218-DV12` (`CONSUMED`) | Gửi yêu cầu giữ chồng kỳ `19–21/12` trên `DV02-FAM-01` → bị chặn ngay bởi **`409 HOLD_CONFLICT`**. |
| `MOCK-DV-02` · `DV02-FAM-01` | `2026-12-20`, `2026-12-21` | **`RELEASED`** (`2` dòng, khớp `1:1`) | `RELEASED_CANCELLED` | Gửi lệnh giữ mới cho kỳ `20–22/12` trên `DV02-FAM-01` → thành công **`201 Created`** (`HELD`). |
| `MOCK-DV-02` · `DV02-FAM-01` | `2026-12-22`, `2026-12-23` | **`HELD`** (`2` dòng, TTL `1800s`, khớp `1:1`) | `ACTIVE` (còn hạn sau restore) | Khách dùng `Scoped Token` đã phục hồi gọi `POST /quotes/{id}/accept` → thành công **`201 CONFIRMED`**. |
| `MOCK-DV-02` · `DV02-FAM-01` | `2026-12-24` | **`HELD`** (`1` dòng, TTL `2.2s`, khớp `1:1`) | `ACTIVE` (chờ quá hạn trên DB mới) | Sau khi quá hạn trên DB phục hồi: gọi `accept` trả **`410 QUOTE_EXPIRED`**, chạy tiếp Worker Sweeper ghi nhận `released_total = 0` (**tổng sự kiện nhả = đúng `1`**). |

- **Số dòng sai lệch giữa DB nguồn và DB phục hồi (`manual_ledger_diff_row_count`):** **`0`**.
- **Bộ đếm phân bổ Đồng Văn (`inventory_days` của `MOCK-DV-02`):** Trước restore = `0 / 0 / 0`, sau restore = `0 / 0 / 0`, sau cả 4 thao tác API = **`0 / 0 / 0`**.
- **Sổ phân bổ Hà Giang (`inventory_days` của `MOCK-HG-01`):** Bảo toàn nguyên vẹn `allocated_sum = 155, held_sum = 0, confirmed_sum = 36`.
- **Khóa hộp thư thử sau phục hồi:** `non_sink_outbox_rows = 0`, kiểm thử chèn `sandbox_sink_locked = false` bị từ chối bởi constraint PostgreSQL (`23514`).

---

### 2.2. Nhiệm vụ 4C — Quy tắc ngày ghi nhận phí theo Tuần ISO (`2026-W50` vs `2026-W51`) & Kiểm thử biên giờ Việt Nam

- **Đối chiếu nguyên nhân ở Vòng 1:** Trong vòng 02A đầu tiên, bài test truyền nhãn kỳ `2026-W50` kèm khoảng ngày tùy chỉnh 14 ngày (`2026-12-07 .. 2026-12-21`) lọc theo `check_in_date`, dẫn tới các đơn lưu trú `18–20/12` (`HG01`, `HG02`) nằm chung trong lô `2026-W50` dù theo lịch tuần ISO-8601 thì `07–13/12/2026` là `2026-W50` và `14–20/12/2026` là `2026-W51`.
- **Quy tắc mẫu chuẩn hóa trong Gói 02A.1 (`ISO_WEEK_ASIA_HO_CHI_MINH_RECOGNITION_TS` — chờ Kế toán thật chốt chính thức trước vận hành):**
  1. Mỗi mã kỳ `YYYY-Www` ánh xạ chặt sang nửa khoảng thời gian chuẩn tuần ISO tại múi giờ `Asia/Ho_Chi_Minh` (`[Thứ Hai 00:00:00+07:00, Thứ Hai tuần kế 00:00:00+07:00)`):
     - **`2026-W50`:** `[2026-12-07T00:00:00+07:00, 2026-12-14T00:00:00+07:00)` (`07/12 → 13/12/2026`).
     - **`2026-W51`:** `[2026-12-14T00:00:00+07:00, 2026-12-21T00:00:00+07:00)` (`14/12 → 20/12/2026`).
  2. Thời điểm ghi nhận dòng đối soát (`recognition_at`, lưu trực tiếp trên `commission_statement_lines` cùng `recognition_basis`) được xác định theo sự kiện kết thúc nghĩa vụ lưu trú: `COMPLETED` dùng `bookings.completed_at`; `NO_SHOW_VERIFIED` dùng `bookings.no_show_verified_at`; `CANCELLED_*` dùng `bookings.cancelled_at`; dòng chỉ có ở sổ đối tác dùng `partner_external_ledger_entries.recorded_at`.
  3. Chỉ mục duy nhất `uq_statement_line_single_booking ON commission_statement_lines (booking_id) WHERE booking_id IS NOT NULL` đảm bảo ở cấp PostgreSQL mỗi đơn chỉ xuất hiện trên **duy nhất 1 dòng thu phí** xuyên suốt mọi kỳ.

**Kết quả chạy thực tế hai kỳ liền kề `2026-W50` & `2026-W51` + cặp đơn sát biên nửa đêm Chủ nhật/Thứ Hai ICT ([02a1_reconciliation_dump.json](./evidence/02a1_reconciliation_dump.json)):**

| Kỳ ISO & Cơ sở | Các đơn / Fixture được ghi nhận (kèm `recognition_at_ict`) | Tổng doanh thu kỳ (`gross_vnd`) | Căn cứ tính phí (`base_vnd`) | Hoa hồng phát sinh 12% (`accrued_vnd`) | Đã thu (`collected_vnd`) | Còn phải thu (`outstanding_vnd`) |
|---|---|---:|---:|---:|---:|---:|
| **`2026-W50`** (`07–13/12`)<br>`MOCK-HG-01` | • `FIN-FIX-04` (`HG07`, hủy `10/12 15:00+07`) → `0 ₫`<br>• `FIN-FIX-03A/B/C` (`HG03/04/06`, xác minh No-show `12/12 10:00..10:10+07`) → `0 / 48k / 96k`<br>• **Đơn biên Chủ nhật** (`completed_at = 2026-12-13T23:59:59+07:00`, tức `16:59:59Z` UTC, gốc `1.500.000 ₫`) → `180.000 ₫` | `2.700.000 ₫` | `2.700.000 ₫` | **`324.000 ₫`** | `0 ₫` | **`324.000 ₫`** |
| **`2026-W51`** (`14–20/12`)<br>`MOCK-HG-01` | • **Đơn biên Thứ Hai** (`completed_at = 2026-12-14T00:00:00+07:00`, dù ở UTC vẫn là Chủ nhật `13/12 17:00:00Z` nhưng theo giờ VN đã sang Thứ Hai tuần `W51`!) → `180.000 ₫`<br>• `FIN-FIX-01` (`HGB-261218-HG02`, trả phòng `20/12 11:30+07`, gốc `1.9M`) → phí `228k`, đã thu `200k`, còn `28k`<br>• `HGB-261218-HG01` (`BB`, trả phòng `20/12 11:45+07`, gốc `2.14M`) → phí `256.800 ₫` | `5.540.000 ₫` | `5.540.000 ₫` | **`664.800 ₫`** | `200.000 ₫` | **`464.800 ₫`** |
| **`2026-W50`** (`07–13/12`)<br>`MOCK-DV-02` | • `FIN-FIX-02` (`HGB-261218-DV08`, trả phòng `13/12 11:30+07`, tổng `1.9M`, loại trừ ăn tối `100k` → căn cứ `1.8M`) → phí `216k`, đã thu `200k`, còn `16k`<br>• `FIN-FIX-05` (`PARTNER-ONLY-DV99`, ghi sổ `13/12 18:00+07`, `1.5M`) → `UNMATCHED_PARTNER_ONLY`, phí `0 ₫` | `3.400.000 ₫` | `1.800.000 ₫` | **`216.000 ₫`** | `200.000 ₫` | **`16.000 ₫`** |
| **`2026-W51`** (`14–20/12`)<br>`MOCK-DV-02` | *(Không có đơn kết thúc trong kỳ `14–20/12` — chứng minh `FIN-FIX-02` và `DV99` không bị lọt sang `W51`)* | `0 ₫` | `0 ₫` | **`0 ₫`** | `0 ₫` | **`0 ₫`** |

- **Kiểm tra chạy lặp cả 4 bảng kê lần 2:** Tổng `receivable_ledgers` giữ nguyên tuyệt đối (`invoiced = 1.204.800 ₫`, `collected = 400.000 ₫`, `outstanding = 804.800 ₫`), `duplicate_booking_fee_lines_count = 0`.

---

### 2.3. Nhiệm vụ 4D — Hai phiên trình duyệt cô lập nối trực tiếp HTTP API → PostgreSQL 16 → Phiếu Ngoại Tuyến

Toàn bộ dấu vết tương quan và tệp HAR đã lọc bí mật nằm tại [02a1_ui_to_db_trace.json](./evidence/02a1_ui_to_db_trace.json), [02a1_ui_to_db_sanitized.har.json](./evidence/02a1_ui_to_db_sanitized.har.json) và hai ảnh chụp trực tiếp [08_e2e_api_hg_bb_pass_360.png](./qa-evidence/08_e2e_api_hg_bb_pass_360.png), [09_e2e_api_dv_offline_pass_360.png](./qa-evidence/09_e2e_api_dv_offline_pass_360.png):

1. **Phiên trình duyệt A (`SESSION_A_HA_GIANG` · `X-Correlation-Id: corr-02a1-hg-session-a`):**
   - **Gián đoạn API trước lúc commit (`E2E-02`):** Máy chủ trả `503 SERVICE_INTERRUPTED_BEFORE_COMMIT` → giao diện hiện rõ cảnh báo đỏ `CHƯA XÁC NHẬN`, không sinh phiếu giả, truy vấn PostgreSQL theo `corr-02a1-hg-session-a` có đúng **`0`** bản ghi.
   - **Mất phản hồi mạng sau khi PostgreSQL đã `COMMIT` & Phát lại cùng khóa (`E2E-03`, `E2E-04`):** Máy chủ commit đơn vào PostgreSQL rồi ngắt socket TCP (`net::ERR_EMPTY_RESPONSE`). Giao diện vẫn báo `CHƯA XÁC NHẬN TRÊN THIẾT BỊ` và giữ nguyên `Idempotency-Key` đang chờ; khi bấm nút `#btn-retry-same-key`, trình duyệt gửi lại đúng khóa đó, nhận `201 (X-Idempotent-Replay: true)`, lấy mã đơn thực `HGB-261218-HG01`, tải `/arrival-pass` và dựng Phiếu. Truy vấn DB theo mã vừa nhận khớp `2.140.000 ₫`, `2` đêm `18–19/12`, `confirmed_units` mỗi đêm chỉ tăng đúng **`+1`** (`2 → 3` ngày `18/12`, `1 → 2` ngày `19/12`), `booking_events` lưu đúng `corr-02a1-hg-session-a`.
2. **Phiên trình duyệt B (`SESSION_B_DONG_VAN` · `X-Correlation-Id: corr-02a1-dv-session-b`):**
   - Bấm gửi yêu cầu trên UI → `POST /api/v1/requests` sinh mã thực `REQ-*` (`AWAITING_HOST`), Màn hình 2 ẩn toàn bộ phiếu/tọa độ cổng và lời gọi `/arrival-pass` trả đúng `409 PASS_NOT_AVAILABLE_UNTIL_CONFIRMED` (`E2E-06`).
   - Sau khi chủ nhà giữ căn `DV02-FAM-01` (`Quote v1` `1.8M` → `Quote v2` `2.05M`), Phiên B bấm `Quote v1` cũ nhận **`409 QUOTE_SUPERSEDED`**, sau đó bấm `Quote v2` nhận **`201`** với mã thực `HGB-261218-DV12` (`2.050.000 ₫`, `2` đêm `CONFIRMED` trên `manual_unit_commitments`, bộ đếm phân bổ vẫn `0/0/0`, `booking_events` lưu đúng `corr-02a1-dv-session-b`) (`E2E-07`).
   - Bật CDP `offline: true`, điều hướng sang `about:blank` rồi mở lại URL Phiếu khi `navigator.onLine = false` → hiển thị đầy đủ mã `HGB-261218-DV12`, `2.050.000 ₫`, `Quote v2 · Rev 0`, chỉ dẫn `85m` và điểm hẹn `Nhà số 02`; sau đó bấm xóa phiếu trên thiết bị làm sạch cả `localStorage`, `sessionStorage` và DOM (`E2E-08`, `E2E-09`).
3. **Log tính độ tương phản màu 18/18 cặp (`tokens.css`):** Tệp [02a1_contrast_18_pairs.json](./evidence/02a1_contrast_18_pairs.json) xuất đầy đủ 9 cặp ngữ nghĩa × 2 chế độ Sáng/Tối = **`18/18` cặp đạt chuẩn WCAG 2.2 AA/AAA**.

---

## 3. Bảng Tổng Hợp Toàn Bộ Phép Kiểm Trong Gói 02A.1 (`PASS` / `FAIL` / `NOT RUN` / `DEFERRED`)

| Nhóm & Mã phép kiểm | Môi trường thực thi | Kết quả | Bằng chứng tương đối |
|---|---|:---:|---|
| **`AT-01` → `AT-07`, `AT-08` *(3-state DV Restore)*, `AT-09-API`, `AT-10` *(W50/W51 ICT)*, `AT-11`** (`11` ca) | PostgreSQL `16.16` (2 kết nối độc lập thật, `AT-03` đủ 20 vòng) + HTTP API + Worker + `MockSmtpSink` + DB Restore `hgb_restore_verify` | **`11/11 PASS`**<br>(`0 FAIL`, `0 NOT RUN`) | [02a1_backend_results.json](./evidence/02a1_backend_results.json)<br>[02a1_junit.xml](./evidence/02a1_junit.xml)<br>[02a1_two_session_traces.json](./evidence/02a1_two_session_traces.json)<br>[02a1_reconciliation_dump.json](./evidence/02a1_reconciliation_dump.json)<br>[02a1_dong_van_restore_audit.json](./evidence/02a1_dong_van_restore_audit.json) |
| **`E2E-01` → `E2E-10`** (`10` ca nối trực tiếp UI → HTTP → PostgreSQL 16) | 2 `BrowserContext` Chrome Headless cô lập (`360×820`) + Live HTTP API + PostgreSQL `16.16` + Service Worker Offline | **`10/10 PASS`**<br>(`0 FAIL`, `0 NOT RUN`) | [02a1_ui_to_db_trace.json](./evidence/02a1_ui_to_db_trace.json)<br>[02a1_ui_to_db_sanitized.har.json](./evidence/02a1_ui_to_db_sanitized.har.json)<br>[08_e2e_api_hg_bb_pass_360.png](./qa-evidence/08_e2e_api_hg_bb_pass_360.png)<br>[09_e2e_api_dv_offline_pass_360.png](./qa-evidence/09_e2e_api_dv_offline_pass_360.png) |
| **`U01` → `U06`, `FIX31-CAPACITY-1A2C`, `AT09-CLEAR-PASS`** (`21` ca nguyên mẫu tĩnh) & **Contrast `18/18`** | Chrome Headless CDP (`360×800`, `360×820`, `390×844`) + `scripts/compute-contrast.mjs` | **`21/21 PASS`** & **`18/18 PASS`** | [qa_results.json](./qa-evidence/qa_results.json)<br>[02a1_contrast_18_pairs.json](./evidence/02a1_contrast_18_pairs.json)<br>[qa_rc2_report.md](./qa_rc2_report.md) |
| **`AT-09 (Thiết bị iOS/Android vật lý trên Staging)`** | Điện thoại iPhone (Safari) & Android (Chrome) vật lý ngoài thực địa | **`DEFERRED`** *(Chờ Chủ dự án cho phép mở Staging)* | Phiếu đo & quy trình đã lập sẵn tại [STAGING_READINESS_AND_AT09_PHYSICAL_RUNBOOK.md](./STAGING_READINESS_AND_AT09_PHYSICAL_RUNBOOK.md) |
| **`AT-12 (Thu cọc trực tuyến, PMS, Channel Manager)`** | Pha mở rộng sản phẩm sau giai đoạn Pilot `PROPERTY_COLLECT` | **`DEFERRED`** *(Theo phạm vi duyệt)* | Giữ `prepay_vnd = 0` trong schema PostgreSQL 16 |

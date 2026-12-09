# Biên Bản Kiểm Thử Độc Lập Giao Diện Nguyên Mẫu RC2 & Tái Kiểm Chứng Tại Gói 02A

**Ngày tái chạy tại Gói 02A:** `07/12/2026` · **Công cụ thực thi:** Google Chrome Headless (CDP) trên máy chủ tĩnh cục bộ `127.0.0.1` (`node tests/run-ui-rc2.mjs`), khung nhìn di động thật `360×800`, `360×820` và `390×844` (`deviceScaleFactor = 2`).  
**Tệp log máy đọc giao diện:** [qa-evidence/qa_results.json](./qa-evidence/qa_results.json) (**`21/21` phép kiểm tra trình duyệt tự động đạt**, `0` yêu cầu mạng ra CDN ngoài, `0` đường dẫn máy cá nhân).  
**Tệp báo cáo tổng & bằng chứng PostgreSQL 16 hai kết nối / Worker / SMTP / Đối soát:** [PACKAGE_02A_ACCEPTANCE_REPORT.md](./PACKAGE_02A_ACCEPTANCE_REPORT.md) và [evidence/02a_backend_results.json](./evidence/02a_backend_results.json) (**`11/11` ca Sandbox `PASS`**, `AT-12` `DEFERRED`).

---

## 1. Bảng Ánh Xạ Các Hạng Mục RC1 → RC2 → Kết Quả Thực Thi Gói 02A

### 1.1. Nhóm Kiến trúc, Giao dịch PostgreSQL 16, Worker & Tài chính (`B01–B05`, `F01`, `Mục 3.1–3.6`)

| Hạng mục | Tệp thực thi trong Repo Gói 02A | Phương pháp kiểm chứng tự động ở Gói 02A | Kết quả thực thi Gói 02A |
|---|---|---|---|
| **B01 · Giữ thủ công ở `allocated=0`** | `db/migrations/001_schema.sql`, `002_triggers_and_indexes.sql`, `src/services/booking-service.mjs` | Hai kết nối PostgreSQL 16 độc lập (`AT-06`) tranh đêm `2026-12-19` trên căn vật lý `'DV02-FAM-01'` khi `inventory_days = (0,0,0)`; thử nhả lặp và đặt lại. | **`PASS` (`AT-06`):** `uq_active_manual_unit_night` chặn bên thua bằng `409 HOLD_CONFLICT` (0 đêm giữ dở); bộ đếm `inventory_days` giữ nguyên `0/0/0`. |
| **B02 & Mục 3.3 · Hạn giữ sau khóa `clock_timestamp()` & Sweeper v2** | `src/services/booking-service.mjs`, `src/worker/sweeper.mjs` | Hai kết nối PostgreSQL 16 (`AT-04`): Phiên A giữ khóa qua mốc hết hạn, Phiên B bắt đầu trước hạn (`NOW() < expires_at`) và lấy khóa sau hạn; đua đồng thời với Sweeper; kiểm biên `< / == / >` và bảo vệ `Quote v2`. | **`PASS` (`AT-04`):** Giao dịch hết hạn **commit bền vững** giải phóng đúng 1 lần trước khi trả `410 QUOTE_EXPIRED`; Sweeper bảo vệ căn của `Quote v2` khi `Quote v1` hết hạn. |
| **B03 & Mục 3.2 · Khóa chống gửi lặp trong giao dịch & Che Token** | `src/services/auth-and-idempotency.mjs`, `src/security/crypto-redact.mjs` | Gửi đồng thời cùng `Idempotency-Key`, đổi IP `Wi-Fi → 4G`, hai phiên khách chung IP, kiểm quyền `401/403` trước khi tra bản ghi chống lặp, mã hóa token `AES-256-GCM` TTL 24h và quét log (`AT-05`, `AT-08`). | **`PASS` (`AT-05`, `AT-08`):** Phát lại nguyên vẹn đơn & token; chặn `401/403` trước replay; `0` rò rỉ token/SĐT/email dạng rõ trong log và bảng DB. |
| **B04 & Mục 3.1 · Đặt ngay 20 vòng tranh căn cuối & Kiểm sức chứa `1+2`** | `src/domain/validators.mjs`, `src/services/booking-service.mjs` | 20 vòng lặp 2 kết nối đảo bên lấy khóa trước (`10 BB`, `10 RO`); kiểm `1+2`, `2+2`, `3+0`; tách thiếu giá `26/12` (`422 PRICE_MISSING`) khỏi thiếu tồn `10/01` (`409 INVENTORY_UNAVAILABLE`); thử lỗi giữa giao dịch (`AT-01..03`). | **`PASS` (`AT-01`, `AT-02`, `AT-03`):** `20/20` vòng đúng 1 đơn `CONFIRMED` + 1 `409`; chặn cả `1+2` trên cả API & UI; lỗi giữa giao dịch rollback 100%. |
| **B05 · Báo giá `v2` & Đổi lịch `HGB-261217-HG05`** | `src/services/booking-service.mjs` | Đổi `17–19/12` (`1.600.000 ₫`) sang `18–20/12` (`1.900.000 ₫`): thử nhánh hết tồn (`409`), hết hạn (`410`), Ops cố bấm accept (`403`) và khách bấm accept (`Rev 1`) (`AT-04`, `AT-07`). | **`PASS` (`AT-04`, `AT-07`):** Nhánh lỗi giữ nguyên đơn cũ `1.6M · Rev 0`; nhánh thành công chỉ cộng đêm `19`, nhả đêm `17`, giữ đêm `18`, nâng `Rev 1`. |
| **F01 & Mục 3.4 · Một mã đơn một số tiền & Sổ đối soát `PROPERTY_COLLECT`** | `src/db/seed.mjs`, `src/services/reconciliation-service.mjs` | Giữ `HGB-261218-HG01` riêng cho `BB 2.140.000 ₫`; tách `FIN-FIX-01` sang `HGB-261218-HG02` (`1.900.000 ₫`); chạy đối soát `2026-W50` hai lần liên tiếp và tra cứu xuyên suốt Phiếu → Bảng kê (`AT-10`). | **`PASS` (`AT-10`):** `FIN-FIX-01` còn `28.000 ₫`, `FIN-FIX-02` còn `16.000 ₫`, No-show `0/48k/96k`, chạy lại không nhân đôi nợ AR, tra cứu `HG01` và `HG02` khớp 100%. |

---

### 1.2. Nhóm Giao diện Di động, Tương phản WCAG Thực Đo & Ngoại tuyến (`21/21` Phép Kiểm Tra Chrome Headless)

| Mã kiểm tra trong `qa_results.json` | Nội dung kiểm chứng trên Chrome Headless (`360px` & `390px`) | Kết quả thực đo |
|---|---|---|
| `U06-TOKEN-PRIMARY`, `U06-TOUCH-44PX`, `U06-LANDING-360-NO-OVERFLOW`, `U06-MOBILE-PASS-360-NO-OVERFLOW`, `U06-ZERO-EXTERNAL-CDN` | Đo `--color-primary`, kích thước nút chạm `VI`/`EN`, kiểm tràn ngang ở `360px` & `390px`, kiểm số request mạng ngoài `127.0.0.1` và tính lại 18 cặp tương phản bằng `scripts/compute-contrast.mjs`. | **`PASS`:** `--color-primary = #0f766e`, nút chạm `44×44 px`, `scrollWidth = 360px`, `0` request CDN ngoài, 100% cặp màu đạt AA/AAA. |
| `U02-PRICE-2A`, `U02-PRICE-2A1C-AND-EN`, `FIX31-CAPACITY-1A2C`, `U02-CAPACITY-2A2C`, `U02-MISSING-PRICE-26DEC`, `U02-INVALID-DATES`, `U02-PAVI-SEPARATED`, `U06-EN-FORM-ERRORS` | Kiểm giá `2A` (`1.80M / 2.04M`) & `2A+1C(7)` (`1.90M / 2.14M`) trên `VI`/`EN`; chặn cả **`1a2c` (`1 NL + 2 TE`)** lẫn `2a2c`; chặn thiếu giá `26/12`; hợp nhất ngày ngược & ngày đã qua về `422 INVALID_DATE_RANGE`; tách `Pả Vi`. | **`PASS`:** Toàn bộ phép tính giá, chặn `1+2`, mã lỗi hợp nhất `422 INVALID_DATE_RANGE` và thông báo form tiếng Anh khớp hợp đồng Mục 8.2. |
| `U05-U01-HG-BB-PASS`, `U01-U04-REQ-HIDES-PASS`, `B05-U01-DV-QUOTE-V2`, `M4-CLOCK-0659-TODAY`, `U03-AFTER-HOURS-SAME-NIGHT-LOCK`, `U05-RACE-DATE-SWITCH-AND-FUTURE-SLA` | Đặt gói `BB` → phiếu `HGB-261218-HG01` (`2.140.000 ₫`); gửi yêu cầu `REQ-261218-DV04` ẩn phiếu/tọa độ cổng; chặn `Quote v1` (`409`), duyệt `Quote v2` → `HGB-261218-DV12` (`2.050.000 ₫`); kiểm giờ trực `06:59` và `22:20 ICT`. | **`PASS`:** Tách bạch tuyệt đối biên nhận `REQ-*` với phiếu `HGB-*`; hẹn đúng `08:30` cùng ngày lúc `06:59` và khóa đơn cùng đêm lúc `22:20`. |
| `U04-REAL-OFFLINE-RELOAD`, `AT09-CLEAR-PASS-ON-DEVICE` | Bật CDP `Network.emulateNetworkConditions({ offline: true })`, điều hướng qua `about:blank` rồi mở lại `mobile_screens_vi_en.html?screen=2`; kiểm chỉ dẫn `85m` + điểm hẹn `Nhà số 02` khi mất cả sóng thoại; thử xóa phiếu trên thiết bị. | **`PASS`:** Mở lại thành công khi `navigator.onLine = false` đầy đủ mã `HGB-261218-DV12`, `2.050.000 ₫`, chỉ dẫn mất sóng và xóa sạch khỏi `localStorage` khi bấm xóa. |

---

## 2. Hình Ảnh Bằng Chứng Di Động Đường Dẫn Tương Đối (`360px`)

````carousel
![Phiếu xác nhận Khách sạn Hà Giang gói BB 2.140.000 ₫ ở 360px](./qa-evidence/03_mobile_360_hg_bb_pass.png)
<!-- slide -->
![Trạng thái REQ-261218-DV04 chưa giữ phòng ẩn hoàn toàn Phiếu nhận phòng ở 360px](./qa-evidence/04_mobile_360_dv_req_pending.png)
<!-- slide -->
![Phiếu Đồng Văn HGB-261218-DV12 sau khi chấp thuận Quote v2 (2.050.000 ₫) ở 360px](./qa-evidence/05_mobile_360_dv_quote_v2_pass.png)
<!-- slide -->
![Khóa gửi yêu cầu cùng đêm lúc 22:20 ICT trả lỗi 422 OUTSIDE_OPERATING_HOURS ở 360px](./qa-evidence/06_mobile_360_after_hours_locked.png)
<!-- slide -->
![Tải lại thành công Phiếu HGB-261218-DV12 (Quote v2 · 2.050.000 ₫) khi ngắt mạng thật ở 360px](./qa-evidence/07_mobile_360_real_offline_reload.png)
<!-- slide -->
![Landing Page chế độ EN tại 360px tính đúng giá 2NL+1TE(7t) = 1,900,000 / 2,140,000 VND](./qa-evidence/01_landing_360_en_2a1c.png)
<!-- slide -->
![Kiểm tra lỗi biểu mẫu diễn tập bằng tiếng Anh trên Landing Page tại 360px](./qa-evidence/02_landing_360_en_validations.png)
````

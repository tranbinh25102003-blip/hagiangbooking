# Hà Giang Booking v3.0 — Gói Phát Hành Tái Lập Sandbox 02A.1

**Phiên bản gói:** `v3.0.1-02a1` · **Múi giờ chuẩn:** `Asia/Ho_Chi_Minh` · **Đơn vị tiền tệ:** `VND nguyên` · **Hộp thư thử:** `@sandbox.local` (`sandbox_sink_locked = true`) · **Trần tự chi Trưởng ca:** `0 ₫`.  
**Báo cáo nghiệm thu tổng Gói 02A.1:** [PACKAGE_02A1_ACCEPTANCE_REPORT.md](./PACKAGE_02A1_ACCEPTANCE_REPORT.md)  
**Giải trình đối chiếu sai lệch Vòng 02A & quy trình phát hành phi tự tham chiếu:** [DISCREPANCY_AND_RELEASE_AUDIT_02A1.md](./DISCREPANCY_AND_RELEASE_AUDIT_02A1.md)  
**Kế hoạch môi trường thử riêng & Phiếu thử thiết bị vật lý AT-09 (chờ Chủ dự án cho phép):** [STAGING_READINESS_AND_AT09_PHYSICAL_RUNBOOK.md](./STAGING_READINESS_AND_AT09_PHYSICAL_RUNBOOK.md)

---

## 1. Cấu Trúc Thư Mục Gói 02A.1 (100% Đường Dẫn Tương Đối, Chuẩn LF Byte-Exact)

```text
.
├── PACKAGE_02A1_ACCEPTANCE_REPORT.md          # Báo cáo tổng nghiệm thu Gói 02A.1 (Mục 4A–4D & Tiêu chí Mục 5)
├── DISCREPANCY_AND_RELEASE_AUDIT_02A1.md      # Diff & giải trình 2 bản báo cáo vòng 02A + quy trình manifest
├── STAGING_READINESS_AND_AT09_PHYSICAL_RUNBOOK.md # Kế hoạch Staging dữ liệu giả & phiếu đo iPhone/Android thật
├── PACKAGE_02A_ACCEPTANCE_REPORT.md           # Báo cáo vòng 02A gốc lưu giữ trong lịch sử repo
├── README.md                                  # Hướng dẫn giải nén, kiểm manifest trước rồi chạy QA độc lập
├── SHA256SUMS.txt                             # Manifest SHA-256 theo byte thô sinh sau lần sửa cuối cùng
├── .gitattributes                             # Khóa chuẩn LF (eol=lf) để SHA-256 theo byte đồng nhất đa nền tảng
├── .env.example                               # Mẫu biến môi trường Sandbox (0 thông tin xác thực thật)
├── package.json & package-lock.json           # Cấu hình Node.js ES Module & lockfile tái lập
├── ha_giang_booking_v3_spec.md                # Đặc tả kỹ thuật v3.0
├── MASTER.md & tokens.css                     # Hệ thống thiết kế & Token màu sRGB (18/18 cặp đạt AA/AAA)
├── landing_page_ha_giang_booking.html         # Giao diện Landing VI/EN
├── mobile_screens_vi_en.html                  # Giao diện Mobile VI/EN (kết nối trực tiếp /api/v1/* + Offline SW)
├── sw.js                                      # Service Worker lưu ngoại tuyến (không can thiệp /api/*)
├── shared/
│   ├── hgb-rc2-store.js                       # Kho lịch, kiểm sức chứa (gồm 1+2) & lưu ngoại tuyến
│   └── hgb-live-api-bridge.js                 # Cầu nối HTTP API thật + X-Correlation-Id + phục hồi mất phản hồi
├── db/migrations/                             # 4 tệp SQL Migration PostgreSQL 16 theo đúng thứ tự khóa ngoại
│   ├── 001_schema.sql
│   ├── 002_triggers_and_indexes.sql
│   ├── 003_ops_cases_cost_bearer_len.sql
│   └── 004_reconciliation_period_recognition.sql
├── src/                                       # Mã nguồn PostgreSQL 16, API, Worker, MockSmtpSink, Đối soát, Backup
├── scripts/
│   ├── cli.mjs                                # CLI chạy migrate, seed, worker-once, restore-verify
│   ├── compute-contrast.mjs                   # Xuất log 18/18 cặp tương phản WCAG từ tokens.css
│   ├── generate-sha256sums.mjs                # Sinh SHA256SUMS.txt theo byte thô & quét chặn đường dẫn máy cá nhân
│   ├── verify-sha256sums.mjs                  # Kiểm chứng 100% mục trong SHA256SUMS.txt trước khi chạy test
│   └── run-all-02a.mjs                        # Chạy trọn bộ 5 bước kiểm chứng (hỗ trợ --out-dir không ghi đè)
├── tests/
│   ├── run-acceptance-02a.mjs                 # AT-01..AT-12 (2 kết nối PG16, W50/W51 ICT, Restore Đồng Văn 3 trạng thái)
│   ├── run-ui-rc2.mjs                         # 21 phép kiểm tra Chrome Headless nguyên mẫu tĩnh
│   └── run-e2e-ui-api-02a1.mjs                # 10 phép kiểm tra E2E 2 trình duyệt cô lập -> HTTP -> PG16 + HAR
├── evidence/
│   ├── round1-02a-678abc8/                    # Toàn bộ bằng chứng vòng 1 giữ nguyên + 2 bản báo cáo & tệp .diff
│   ├── 02a1_contrast_18_pairs.json            # Log tính độ tương phản 18/18 cặp màu Light & Dark
│   ├── 02a1_backend_results.json & 02a1_junit.xml
│   ├── 02a1_two_session_traces.json           # Vết 20 vòng AT-03, AT-04, AT-06 có PID & thời gian chờ khóa
│   ├── 02a1_reconciliation_dump.json          # Bảng kê 2 kỳ liền kề 2026-W50 & 2026-W51 + biên 23:59:59/00:00:00 ICT
│   ├── 02a1_dong_van_restore_audit.json       # Danh sách căn/đêm trước & sau restore (0 dòng lệch) + API sau restore
│   ├── 02a1_ui_to_db_trace.json               # Đối chiếu mã tương quan & mã đơn thực từ UI -> HTTP -> DB -> Phiếu
│   └── 02a1_ui_to_db_sanitized.har.json       # Nhật ký HAR HTTP 1.2 đã lọc sạch token/email/SĐT
└── qa-evidence/                               # qa_results.json & 9 ảnh chụp màn hình 360px (gồm ảnh E2E API)
```

---

## 2. Quy Trình Kiểm Chứng Độc Lập Dành Cho Người Nhận ("Người Thứ Hai" — Mục 4A)

Gói bàn giao đi kèm tệp **`hgb-package-02a1.bundle`** (chứa đầy đủ toàn bộ lịch sử Git và mã nguồn) và biên bản phát hành tách rời **`RELEASE_RECORD_02A1.json`** (ghi rõ `source_commit_sha`, `manifest_sha256`, `git_bundle_sha256` bên ngoài cây commit để tránh báo cáo tự tham chiếu mã commit chứa chính nó).

### Bước 1 — Giải nén / Clone vào thư mục sạch & Xác minh Manifest TRƯỚC KHI chạy bất kỳ lệnh sinh bằng chứng nào

```bash
# Clone từ tệp Git bundle sang một thư mục sạch hoàn toàn mới
git clone hgb-package-02a1.bundle hgb-02a1-clean-verify
cd hgb-02a1-clean-verify

# Kiểm tra mã commit nguồn đối chiếu với RELEASE_RECORD_02A1.json
git rev-parse HEAD

# BẮT BUỘC: Xác minh 100% tệp trong gói khớp byte với SHA256SUMS.txt TRƯỚC KHI cài đặt hay chạy test
node scripts/verify-sha256sums.mjs
```

### Bước 2 — Cài đặt phụ thuộc, Migration từ DB rỗng, Seed 2 lần liên tiếp & Chạy bộ QA vào thư mục riêng

```bash
# Cài đặt phụ thuộc đúng phiên bản từ package-lock.json
npm ci

# Khởi chạy PostgreSQL 16.16 sandbox và áp dụng 4 tệp migration từ DB rỗng
npm run db:migrate

# Chạy seed 2 lần liên tiếp để chứng minh tính lặp lại (repeatable seed)
npm run db:seed
npm run db:seed

# Chạy trọn bộ 5 bước QA (Contrast 18 cặp + Backend AT-01..AT-12 + UI tĩnh + E2E 2 trình duyệt UI->API->DB)
# ghi toàn bộ kết quả chạy mới sang thư mục riêng ./clean-repro-output để giữ nguyên bằng chứng gốc!
npm run qa:repro-clean

# Kiểm chứng lại SHA256SUMS.txt của bộ bằng chứng gốc vẫn nguyên vẹn 100% sau khi chạy xong
npm run manifest:verify
```

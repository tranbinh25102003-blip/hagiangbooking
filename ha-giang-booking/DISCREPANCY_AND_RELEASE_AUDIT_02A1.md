# Báo Cáo Đối Chiếu Sai Lệch Vòng 02A & Quy Trình Đóng Gói Tái Lập Gói 02A.1

**Ngày lập:** `07/12/2026` · **Phạm vi:** Giải trình kỹ thuật có căn cứ cho sai lệch mã băm của `PACKAGE_02A_ACCEPTANCE_REPORT.md` ở Mục 3 phiếu rà soát và thiết lập quy trình phát hành phi tự tham chiếu (non-self-referential release) cho **Gói 02A.1**.

---

## 1. Truy Xuất Hai Phiên Bản Báo Cáo Vòng 02A & Giải Thích Nguyên Nhân Gốc Rễ

Cả hai phiên bản tệp `PACKAGE_02A_ACCEPTANCE_REPORT.md` của vòng 02A đều còn nguyên vẹn và đã được lưu trữ đối chứng tại thư mục [evidence/round1-02a-678abc8/](./evidence/round1-02a-678abc8/) cùng toàn bộ log JSON/JUnit/trace vòng đầu:

| Phiên bản tệp lưu trữ đối chứng | Dung lượng (Byte) | SHA-256 tính theo byte (Raw LF) | Nguồn gốc & Vai trò trong Vòng 1 |
|---|---:|---|---|
| [PACKAGE_02A_ACCEPTANCE_REPORT_checkout_3c5ff02b.md](./evidence/round1-02a-678abc8/PACKAGE_02A_ACCEPTANCE_REPORT_checkout_3c5ff02b.md) | `30.727` | `3c5ff02bcc3057dca05548c998baca67d34a94a2746dd82977d4a4c4603c9f93` | **Bản gốc thuộc Commit `678abc8ee47598a0f00f109f46e76c096448b5f5`**, khớp chính xác 100% với dòng `./PACKAGE_02A_ACCEPTANCE_REPORT.md` trong [SHA256SUMS_round1.txt](./evidence/round1-02a-678abc8/SHA256SUMS_round1.txt) (`18938467ad7bfb262e17e9d042dc050f74a94b298b6c42fb202088fed510dde9`). |
| [PACKAGE_02A_ACCEPTANCE_REPORT_sent_bf34d07d.md](./evidence/round1-02a-678abc8/PACKAGE_02A_ACCEPTANCE_REPORT_sent_bf34d07d.md) | `30.040` | `bf34d07d72a2227bc45d21ca4e0f24c45fb4eb5c9252d606ce4773694fe8777c` | **Bản sao xuất riêng ra thư mục hiển thị giao diện (UI Artifact)** sau khi commit `678abc8` đã đóng. Khi tạo bản sao hiển thị này, tác giả chèn thêm dòng ghi mã commit `678abc8...` vào đầu tệp và rút gọn một số liên kết phụ mà không chạy lại `SHA256SUMS.txt`. |

### Nội dung khác biệt chính xác giữa hai bản (`5` khối diff, `0` thay đổi số liệu kiểm thử)

Tệp unified diff đầy đủ từng dòng: [report_02a_checkout_vs_sent.diff](./evidence/round1-02a-678abc8/report_02a_checkout_vs_sent.diff).

1. **Khối 1 (`@@ -1,8 +1,9 @@` — Tự tham chiếu mã commit sau khi đóng gói):** Bản gửi (`bf34d07d...`) chèn thêm 1 dòng tiêu đề `**Kho Git Sandbox cục bộ:** ha-giang-booking (Nhánh main, Commit HEAD: 678abc8ee47598a0f00f109f46e76c096448b5f5 ...)` và thêm con số `49` vào cụm `"Bảng mã băm toàn vẹn 49 tệp bàn giao"`. Vì mã băm Git commit phụ thuộc vào toàn bộ nội dung cây thư mục được commit, một tệp nằm *bên trong* commit không bao giờ có thể chứa chính mã SHA-1 của commit đó mà vẫn khớp `SHA256SUMS.txt` đã chốt trước khi commit.
2. **Khối 2 (`@@ -17,12 +18,12 @@` — Định dạng liên kết mã nguồn ở Bảng Mục 1):** Trong bản checkout (`3c5ff02b...`), các đường dẫn mã nguồn được viết dạng liên kết Markdown tương đối (`[src/domain/validators.mjs](./src/domain/validators.mjs)`). Khi chép riêng báo cáo ra thư mục giao diện (nơi lúc đó chưa chép thư mục `src/`), bản gửi đổi chúng thành dạng mã inline (`` `src/domain/validators.mjs` ``) để tránh liên kết gãy ngoài repo.
3. **Khối 3 (`@@ -37,18 +38,18 @@` — Lược bớt liên kết ảnh chụp thứ hai ở cột cuối Bảng Mục 2):** Ở 5 dòng `AT-01`, `AT-04`, `AT-09`, `AT-11`, bản checkout giữ liên kết kép (JSON + ảnh `.png`), còn bản gửi chỉ giữ liên kết JSON chính ở cuối ô bảng.
4. **Khối 4 (`@@ -68,8 +69,6 @@` — Lược dòng chú thích dẫn chiếu trước Bảng 3.2):** Bản gửi bỏ 1 dòng chú thích nghiêng `*(Chi tiết toàn bộ các dòng JSON nằm trong ...)*` ngay trên Bảng 3.2.
5. **Khối 5 (`@@ -85,7 +84,7 @@` — Rút gọn cụm ngoặc đơn mở đầu Mục 4):** Bản gửi bỏ cụm giải thích trong ngoặc `(không kết nối hạ tầng bán thật, không mở thu tiền, không gửi tin nhắn thật ra ngoài)` ở câu đầu Mục 4.

**Kết luận đối chứng:** Bản thuộc lô phát hành kỹ thuật chuẩn của vòng 1 là bản trong commit `678abc8` (`3c5ff02b...`). Không có bất kỳ con số VND, PID, dấu thời gian chờ khóa hay trạng thái `PASS / DEFERRED` nào khác nhau giữa hai bản.

---

## 2. Quy Trình Đóng Gói Tái Lập Phi Tự Tham Chiếu Áp Dụng Từ Gói 02A.1

Để triệt tiêu hoàn toàn lỗi lệch manifest và cung cấp đầy đủ 100% mã nguồn + lịch sử Git cho người nhận độc lập:

1. **Khóa chuẩn xuống dòng LF theo byte (`.gitattributes`):** Mọi tệp văn bản trong repo được cố định `eol=lf` không BOM. Kịch bản `scripts/generate-sha256sums.mjs` và `scripts/verify-sha256sums.mjs` đều tính **SHA-256 trực tiếp trên byte thô của tệp trên đĩa** (tương thích 100% với lệnh `sha256sum -c SHA256SUMS.txt` chuẩn POSIX và PowerShell `Get-FileHash`).
2. **Tách tuyệt đối Báo cáo trong Commit và Biên bản Phát hành ngoài Commit:**
   - Mọi báo cáo nằm *bên trong* cây nguồn (`PACKAGE_02A1_ACCEPTANCE_REPORT.md`, `README.md`, `STAGING_READINESS_AND_AT09_PHYSICAL_RUNBOOK.md`) **không tự điền mã commit chứa chính nó**.
   - Sau lần chỉnh sửa tệp theo dõi cuối cùng, chạy `npm run manifest:generate` để chốt `SHA256SUMS.txt`, rồi mới thực hiện `git commit`.
   - Mã `source_commit_sha`, `manifest_sha256`, `git_bundle_sha256` và `clean_repro_run_id` được ghi vào **Biên bản Phát hành tách rời bên ngoài cây commit** (`RELEASE_RECORD_02A1.json` đặt cạnh tệp `hgb-package-02a1.bundle`).
3. **Bàn giao trọn gói Git Bundle kèm kiểm chứng "Người thứ hai" (Independent QA):**
   - Đóng gói toàn bộ kho nguồn bằng `git bundle create hgb-package-02a1.bundle --all` (chứa đủ mọi commit từ `PR 1` tới `02A.1`).
   - Người kiểm thử độc lập giải nén / `git clone hgb-package-02a1.bundle` sang một thư mục sạch hoàn toàn mới:
     - **Bước A (Trước khi chạy test):** Chạy `node scripts/verify-sha256sums.mjs` → xác nhận `100%` tệp trong thư mục clone khớp byte với `SHA256SUMS.txt` (bao gồm cả báo cáo tổng).
     - **Bước B (Chạy QA độc lập không ghi đè bằng chứng gốc):** Chạy `npm run db:migrate`, `npm run db:seed` hai lần và `npm run qa:repro-clean` (`--out-dir clean-repro-output`). Toàn bộ kết quả lần chạy mới được lưu riêng vào `clean-repro-output/`, giữ nguyên vẹn 100% bằng chứng gốc trong `evidence/` và `SHA256SUMS.txt` để đối chiếu song song hai lần chạy.

# Hà Giang Booking v3.0 (RC2 / Package 02A) — Design System Master (`MASTER.md`)

> **Phiên bản:** `v3.0-02A` · **Đóng gói tự chứa:** Nạp trực tiếp qua `./tokens.css` (0 phụ thuộc CDN ngoài).
> **Công cụ kiểm chứng độ tương phản:** Sinh tự động trực tiếp từ `./tokens.css` bằng `node scripts/compute-contrast.mjs` theo công thức độ chói tương đối IEC 61966-2-1 / WCAG 2.2 `(L1 + 0.05) / (L2 + 0.05)`.

## 1. Điều kiện đo độ tương phản & Hai ngưỡng đánh giá

1. **Điều kiện đo màu (Measurement Conditions):**
   - Tất cả bề mặt nền và màu chữ trong `./tokens.css` là màu đặc không trong suốt (`alpha = 1.0`) trong không gian màu chuẩn `sRGB`, đo trực tiếp trên giá trị `getComputedStyle` của hai chế độ `:root` (Light) và `[data-theme="dark"]` (Dark).
   - Kết luận đạt **WCAG 2.2 AA về độ tương phản màu (SC 1.4.3 & SC 1.4.11)** dựa trên bảng thực đo dưới đây kết hợp kiểm tra bàn phím, vòng `:focus-visible` `3px`, nhãn biểu mẫu và `role="alert"`. Kiểm toán toàn bộ tiêu chí WCAG trên thiết bị đọc màn hình vật lý thực hiện ở cổng staging trước mở bán.
2. **Mục tiêu vùng chạm của dự án (`44×44 CSS px`):**
   - Cao hơn mức sàn WCAG 2.2 SC 2.5.8 (`24×24 CSS px`): mọi nút, công tắc `VI/EN`, ô nhập và liên kết hành động đạt `>= 44×44 CSS px`, không tràn ngang ở viewport `360px` (`scrollWidth <= 360px`).

## 2. Bảng độ tương phản thực đo từ `./tokens.css` (18 cặp Sáng / Tối)

| Vai trò hiển thị | Token Chữ / Nền | Light Hex | Light Contrast | Dark Hex | Dark Contrast | Ngưỡng yêu cầu |
|---|---|---|---:|---|---:|---|
| Chữ chính / Nền trang (`16px`) | `--color-foreground` / `--color-background` | `#0F172A` / `#FAF9F6` | **16.96 : 1** (AAA) | `#F8FAFC` / `#0F172A` | **17.06 : 1** (AAA) | `>= 4.5:1` |
| Chữ chính / Mặt thẻ (`14–22px`) | `--color-card-foreground` / `--color-card` | `#0F172A` / `#FFFFFF` | **17.85 : 1** (AAA) | `#F8FAFC` / `#1E293B` | **13.98 : 1** (AAA) | `>= 4.5:1` |
| Chữ phụ / Mặt thẻ (`12–14px`) | `--color-muted-foreground` / `--color-card` | `#334155` / `#FFFFFF` | **10.35 : 1** (AAA) | `#CBD5E1` / `#1E293B` | **9.85 : 1** (AAA) | `>= 4.5:1` |
| Chữ phụ / Nền phụ (`12–14px`) | `--color-muted-foreground` / `--color-muted` | `#334155` / `#F1F5F9` | **9.45 : 1** (AAA) | `#CBD5E1` / `#334155` | **6.97 : 1** (AA) | `>= 4.5:1` |
| Nút chính (`14px bold`) | `--color-on-primary` / `--color-primary` | `#FFFFFF` / `#0F766E` | **5.47 : 1** (AA) | `#042F2E` / `#2DD4BF` | **7.77 : 1** (AAA) | `>= 4.5:1` |
| Huy hiệu Xác nhận ngay (`12px bold`) | `--color-instant-fg` / `--color-instant-bg` | `#14532D` / `#DCFCE7` | **8.30 : 1** (AAA) | `#86EFAC` / `#052E16` | **10.62 : 1** (AAA) | `>= 4.5:1` |
| Huy hiệu Giữ sổ thủ công (`12px bold`) | `--color-manual-fg` / `--color-manual-bg` | `#78350F` / `#FEF3C7` | **8.15 : 1** (AAA) | `#FDE68A` / `#451A03` | **12.03 : 1** (AAA) | `>= 4.5:1` |
| Thông báo lỗi / Hết phòng (`12–13px`) | `--color-danger-fg` / `--color-danger-bg` | `#7F1D1D` / `#FEE2E2` | **8.20 : 1** (AAA) | `#FECACA` / `#450A0A` | **11.16 : 1** (AAA) | `>= 4.5:1` |
| Thông báo thông tin (`12px`) | `--color-info-fg` / `--color-info-bg` | `#0C4A6E` / `#E0F2FE` | **8.24 : 1** (AAA) | `#BAE6FD` / `#082F49` | **10.46 : 1** (AAA) | `>= 4.5:1` |

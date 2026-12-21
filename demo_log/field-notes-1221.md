# Nhật ký đo trên nhà kính thật, 2026-12-21 (giờ UTC)

Thiết bị `esp32-01`, firmware có giới hạn chạy liên tục và hiệu chỉnh cảm biến. Máy chủ `node server.js`, broker TLS 8883. Dữ liệu gốc: `field-export-1221/` (xuất từ SQLite bằng `app/tools/export.js`), kết quả từng pha: `field-t*.json` (do `app/tools/field-test.js` ghi).

| Ca | Thao tác | Mốc thời gian / số liệu |
|---|---|---|
| T1 | Không can thiệp | boot 12, 06:54:43 → 07:05:17 (634 s), seq 1–182, mất 0, trùng 0, khoảng cách lớn nhất giữa hai bản 5,075 s |
| T8 | Tắt máy chủ (Ctrl-C) khoảng 70 s | bản live cuối seq 184 lúc 07:05:27, bản live đầu sau đó seq 199 lúc 07:06:38; gửi bù seq 185–198 (14 bản); mất 0, trùng 0 |
| T9 | Đếm `mqtt_messages` | trước 5 581 (07:05:27), sau 5 605 (07:07:22) |
| T16 | `Stop-Process -Force` tiến trình máy chủ lúc 07:07:29, bật lại 07:08:2x | trước 5 607, sau 5 626; live cuối seq 209, gửi bù seq 210–219 (10 bản), live tiếp seq 220; mất 0, trùng 0 |
| T11b | `start_hold` lúc 07:09:09, kill máy chủ lúc 07:09:09.7 | log nối tiếp COM3: 07:10:09 `FSM CHAY -> DUNG: mat lien lac 60s, tu dung` |
| T15 | `start` lúc 07:11:21, reset cứng bằng chân EN (RTS) lúc 07:11:26 khi bơm đang CHAY | log nối tiếp: `Khoi dong #13`, bản tin đầu boot 13 seq 1 pump DUNG; bảng boot: 12 → 13 |

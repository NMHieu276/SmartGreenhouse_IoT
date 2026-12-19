# Kiểm tra TLS + ACL trên broker đang chạy

- Thời điểm: 2026-12-19T06:47:21.371Z
- Máy chạy: KoNoDioDa (win32), broker `127.0.0.1:8883` (TLS), chủ đề gốc `vju/nhakinh`
- Công cụ: `mqtt_broker/tools/check-security.js`. Tài khoản thử lấy từ `accounts.local`; không ghi mật khẩu vào báo cáo.

| Mã | Tình huống | Kỳ vọng | Kết quả thực | Đạt |
| --- | --- | --- | --- | --- |
| A1 | MQTT CONNECT gửi thẳng (không TLS) vào cổng TLS | không nhận được CONNACK | không có CONNACK, kết nối bị đóng | đạt |
| A2 | Máy khách không có CA của nhóm (xác minh chứng chỉ máy chủ) | từ chối chứng chỉ | UNABLE_TO_VERIFY_LEAF_SIGNATURE | đạt |
| A3 | Đăng nhập `app` bằng mật khẩu sai | CONNACK 4 (sai tên/mật khẩu) | MQTT CONNACK code 4 | đạt |
| A4 | Kết nối ẩn danh (không tên, không mật khẩu) | CONNACK 4 | MQTT CONNACK code 4 | đạt |
| B1 | `sim-01` publish vào nhánh telemetry của thiết bị khác | bản tin bị bỏ | không ai nhận được | đạt |
| B2 | `viewer` publish lệnh vào nhánh cmd | bản tin bị bỏ | không ai nhận được | đạt |
| B3 | `sim-01` đăng ký `#` và `+/cmd` để nghe lén lệnh của thiết bị khác | đăng ký bị từ chối (0x80), không nhận gì | không nhận được bản tin nào | đạt |
| B4 | `app` (quyền hợp lệ) publish lệnh và đọc lại | thành công | nhận được | đạt |
| B5 | `sim-01` kết nối kèm Last Will vào `status` của thiết bị khác | CONNACK 5 (không được phép) | MQTT CONNACK code 5 | đạt |

Tổng: 9/9 đạt. Nhật ký từ chối của broker nằm trong tệp đặt bởi `MQTT_LOG_FILE` (nếu có).

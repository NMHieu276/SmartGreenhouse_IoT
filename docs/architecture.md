# Kiến trúc Hệ thống Nhà kính IoT (Farm House Rev 1.0.1)

## 1. Đối chiếu phần cứng từ TH01 (`Farm House Rev 1.0.1`)

Tài liệu TH01 xác định hai họ vi điều khiển trong mô hình nhà kính:
1. **ESP32 (`ESP32-DEVKITC-32E`, U1)**: Xử lý kết nối WiFi/MQTT, điều khiển tải công suất qua driver/transistor, máy trạng thái máy bơm, LCD I2C và nút nhấn.
2. **Arduino Uno R3**: Có thể đóng vai trò I2C Slave (`0x08`) đọc cảm biến `DHT11` tại chân `D8` và trả 4 byte (`t*10`, `h*10`) qua I2C (`A4 = SDA`, `A5 = SCL`), hoặc ESP32 đọc trực tiếp `DHT11` tại `DATA_RH` (`GPIO 23`, trở kéo lên `R27`).

### Bảng chân kết nối chi tiết (Schematic trang 4)

> Bảng này là số chân theo **sơ đồ nguyên lý (bài TH01)**, tức `BOARD_PROFILE_LAB_KIT 0`. Mô hình thật dùng bộ chân kit Lab (`=1`: DHT 14, I2C 33/32, LED 26/27, dải LED 12/13, bơm 15/17 kích mức thấp, còi 21). Bảng so sánh hai bộ nằm ở `README.md` mục 1.

| Nhóm | Ký hiệu mạch | Chân ESP32 | Linh kiện trung gian | Đầu nối / Tải |
|---|---|---|---|---|
| Cảm biến nhiệt/ẩm | `DATA_RH` | GPIO 23 | Trở kéo lên `R27` | Cảm biến `DHT11` (giao tiếp 1 dây) |
| Giao tiếp I²C | `SDA`, `SCL` | GPIO 21, 22 | Điện trở kéo bus I2C | LCD 16x2 I2C (`0x27`) / Uno R3 (`0x08`) |
| Đèn báo | `LED_R` | GPIO 25 | Transistor `MMBT3904` (`Q18`) | LED đỏ `D3` |
| Đèn báo | `LED_G` | GPIO 26 | Transistor `MMBT3904` (`Q12`) | LED xanh `D16` |
| Dải LED chiếu sáng | `ARRAY_LED3`, `ARRAY_LED4` | GPIO 14, 13 | IC đệm `N531` (`U11`, `U12`) | 2 nhánh dải LED đơn sắc |
| Động cơ 1 (Máy bơm) | `MOTOR1_INT1`, `MOTOR1_INT2` | GPIO 32, 33 | IC cầu H `44950LITR` (`U2`) | Đầu nối `MOTOR1` |
| Động cơ 2 (Quạt gió) | `MOTOR2_INT1`, `MOTOR2_INT2` | GPIO 18, 19 | IC cầu H `44950LITR` (`U3`) | Đầu nối `MOTOR2` |
| Âm báo | `BUZZER` | GPIO 27 | Transistor / còi thụ động | Buzzer |
| Nút nhấn | `BTN` | GPIO 4 | `INPUT_PULLUP` nối GND | Nút nhấn vật lý (ngắt ngoài) |

> **Lưu ý thiết kế mạch**: Không nối trực tiếp tải công suất (máy bơm, quạt, dải LED) vào chân GPIO của ESP32 vì dòng ra tối đa mỗi GPIO chỉ khoảng ~12–40 mA ở mức logic 3.3V. Tải phải đi qua transistor (`MMBT3904`), IC đệm (`N531`) hoặc mạch cầu H (`44950LITR`) dùng nguồn tải riêng.

## 2. Giao thức Topic MQTT (`BASE = vju/nhakinh`)

Với mỗi thiết bị `<dev>` (ví dụ `esp32-01`):

| Topic | Chiều | QoS / Retain | Nội dung |
|---|---|---|---|
| `vju/nhakinh/<dev>/status` | Device → Broker | QoS 1, Retain | `"online"` khi kết nối; `"offline"` qua Last Will & Testament khi mất kết nối đột ngột |
| `vju/nhakinh/<dev>/telemetry` | Device → Broker | QoS 0 | JSON chu kỳ (mặc định 5s): `t`, `h`, `code`, `ledR`, `ledG`, `ledArray`, `fanDuty`, `auto`, `th`, `pump{st,duty,out,lim,cd,el,cool,msg}`, `lock`, `fan{by,lease}`, `buf`, `seq`, `boot` |
| `vju/nhakinh/<dev>/event` | Device → Broker | QoS 0 | Nhật ký sự kiện mức `B`/`I`/`W`/`E` |
| `vju/nhakinh/<dev>/cmd` | App → Device | QoS 1 | Lệnh JSON kèm `cmd_id`, `src` (`manual`/`auto`), `lease` |
| `vju/nhakinh/<dev>/ack` | Device → App | QoS 1 | `{"cmd_id","status":"applied|rejected|duplicate","reason","state"}` |

## 3. Phân quyền RBAC trên App

| Vai trò | Quyền (`PERMISSIONS`) | Chức năng |
|---|---|---|
| `viewer` (`xem`) | `view` | Xem thông số, biểu đồ, bản sao số, lịch sử lệnh và nhật ký luật |
| `operator` (`van-hanh`) | `view`, `control` | Điều khiển LED đỏ/xanh, dải LED, quạt, chạy/dừng bơm, buzzer, đổi chế độ auto/manual, **BẬT** khóa an toàn |
| `admin` (`quan-tri`) | `view`, `control`, `configure`, `audit` | Toàn quyền + cấu hình ngưỡng/bơm/chu kỳ, dữ liệu thử, **MỞ** khóa an toàn, gửi JSON tự do, xem Audit Log |

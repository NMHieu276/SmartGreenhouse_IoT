# SmartGreenhouse_IoT — Hệ thống Giám sát & Điều khiển Nhà kính IoT

Dự án hoàn chỉnh (Firmware ESP32/Uno + MQTT Broker + Web App + Digital Twin) được thiết kế dựa trên cấu trúc phần cứng **Farm House Rev 1.0.1** (bài thực hành `TH01`) và kiến trúc phần mềm tin cậy/an toàn từ `GreenHouse_IoT-main`.

```
[DHT11 / Uno R3 (I2C 0x08)]
         │
         ▼
[ESP32-DEVKITC-32E (firmware/)] ──MQTT / MQTTS──► [MQTT Broker (mqtt_broker/)] ◄── [App Node.js (app/)] ──► http://localhost:3000
  • Đo nhiệt độ, độ ẩm (DHT11)                         • TLS :8883 + tài khoản + ACL     • SQLite (node:sqlite) + CSV
  • LED Đỏ / LED Xanh / Dải LED 3 & 4                  • Last Will, retained, QoS 0/1    • Dashboard + Bản sao số 2.5D/3D
  • Máy bơm (Motor1 FSM) & Quạt (Motor2 PWM)                                              • Luật tự động (30/28°C) + RBAC
  • Buzzer + LCD 16x2 I2C + Nút nhấn ISR
```

## 1. Cấu trúc phần cứng nhà kính (Farm House Rev 1.0.1)

Dựa theo schematic trang 4 (`ESP32-DEVKITC-32E`, ký hiệu `U1`) và cấu trúc 2 họ vi điều khiển (ESP32 + Arduino Uno R3):

Firmware có hai bộ chân, chọn bằng `BOARD_PROFILE_LAB_KIT` trong `firmware/src/config.h`. **Bộ đang dùng trên mô hình thật là `1` (kit phòng Lab)**; bộ `0` theo sơ đồ nguyên lý trang 4 (bài TH01).

| Thành phần | Tín hiệu | GPIO kit Lab (`=1`, đang dùng) | GPIO sơ đồ TH01 (`=0`) | Mạch trung gian / Ghi chú |
|---|---|---|---|---|
| **Cảm biến nhiệt độ & độ ẩm** | `DATA_RH` | **14** | 23 | DHT11 (1-wire + trở kéo lên `R27`). Firmware thử đọc qua Uno R3 (I2C `0x08`) trước, không có Uno thì đọc thẳng chân này |
| **Cảm biến mưa YL-83** | `ADC-U1` | Uno `A2` | Uno `A2` | Đọc analog ở Uno, gửi sang ESP32 trong gói I2C 6 byte (nhiệt độ, độ ẩm, độ ướt). Telemetry có trường `rain` (0–100% ướt, từ 30% tính là đang mưa; `null` nếu Uno chưa nạp bản mới) |
| **Bus I²C (LCD 16x2 / Uno R3)** | `SDA`, `SCL` | **33**, **32** | 21, 22 | Chung bus với LCD `0x27` và Uno R3 (`A4/A5`, địa chỉ `0x08`) |
| **LED báo đỏ** | `LED_R` | **26** | 25 | Đèn `D3` qua transistor `MMBT3904` (`Q18`) |
| **LED báo xanh** | `LED_G` | **27** | 26 | Đèn `D16` qua transistor `MMBT3904` (`Q12`), kiêm chỉ báo quạt/làm mát |
| **Dải LED chiếu sáng 3 & 4** | `ARRAY_LED3`, `ARRAY_LED4` | **12**, **13** | 14, 13 | Qua đệm `N531` (`U11`, `U12`), hỗ trợ Tắt / Bật / Nháy |
| **Động cơ 1 (Máy bơm tưới)** | `MOTOR1_INT1`, `MOTOR1_INT2` | **15** (giữ LOW), **17** (kích mức thấp: HIGH = tắt) | 32, 33 (kích mức cao) | Driver `44950LITR` (`U2`), PWM qua máy trạng thái `DUNG / CHAY / LOI` |
| **Động cơ 2 (Quạt thông gió)** | `MOTOR2_INT1`, `MOTOR2_INT2` | **18**, **19** | 18, 19 | Driver `44950LITR` (`U3`), điều khiển PWM 0–100% |
| **Còi Buzzer** | `BUZZER` | **21** | 27 | Phát âm báo / giai điệu không chặn (`LEDC`) |
| **Nút nhấn phần cứng** | `BTN` | **4** | 4 | Ngắt ngoài (`INPUT_PULLUP`), chống dội bằng thời gian |

## 2. Cấu trúc thư mục

| Thư mục | Nội dung |
|---|---|
| `mqtt_broker/` | Broker MQTT v3.1.1 tích hợp bằng Node.js (`broker.js`, chạy ngay không cần cài Mosquitto), TLS + xác thực + ACL (`security.js`, `acl`, `tools/setup-secure.js`, `tools/check-security.js`); `mosquitto.conf` chỉ là cấu hình tham khảo nếu muốn dùng Mosquitto |
| `app/` | Server Node.js (không phụ thuộc thư viện native C++ — dùng `node:sqlite`), MQTT store, CSV logger, luật tự động, phân quyền RBAC, Dashboard & Bản sao số tương tác |
| `firmware/` | Mã nguồn PlatformIO cho **ESP32** (`src/main.cpp`, `config.h`, `lcd.h`, `melodies.h`, `webpage.h`) và **Arduino Uno R3** (`uno_dht/`) |
| `docs/` | Tài liệu kiến trúc & 5 sơ đồ UML PlantUML bắt buộc + 1 sơ đồ phụ (`docs/uml/`) |

## 3. Chạy nhanh trên Windows / macOS / Linux (chỉ cần Node.js >= 22)

Dự án sử dụng các module chuẩn của Node.js (`node:sqlite`, `node:net`, `node:http`, `node:crypto`), **không cần cài thêm package ngoài hay Mosquitto** để chạy thử nghiệm toàn bộ hệ thống.

### Cách 1: Chạy tất cả bằng 1 lệnh (Broker + Web App + ESP32 Giả lập)

   ```sh
   cd app
   node tools/dev-all.js
```

Sau đó mở trình duyệt tại **http://localhost:3000**.
Trang đăng nhập sẽ hiển thị sẵn 3 tài khoản kiểm thử (khi bật `SHOW_TEST_PASSWORDS=1` ở localhost):
- `xem` (`viewer`): chỉ xem thông số, biểu đồ, lịch sử.
- `van-hanh` (`operator`): bật/tắt đèn, dải LED, chạy/dừng bơm, quạt, chế độ tự động, khóa an toàn.
- `quan-tri` (`admin`): toàn quyền cấu hình ngưỡng, thông số bơm, mở khóa an toàn, gửi JSON, xem audit.

### Cách 2: Chạy tách 3 terminal

```sh
# Terminal 1: Khởi động MQTT Broker (TLS :8883 nếu đã chạy setup-secure.js, ngược lại TCP :1883 không bảo mật)
node mqtt_broker/broker.js

# Terminal 2: Khởi động Web App & Rule Engine (port 3000)
cd app
node tools/user.js init
node server.js

# Terminal 3: Chạy thiết bị ESP32 giả lập (esp32-01)
cd app
node tools/sim_esp32.js
```

### Lưu và xuất dữ liệu đo

Mọi bản tin MQTT (số đo, sự kiện, trạng thái trực tuyến) được lưu nguyên bản vào `app/data/mqtt.sqlite`, lệnh/ack/độ trễ vào cùng CSDL, và số đo + sự kiện còn được ghi CSV theo ngày trong `app/data/<thiết bị>/`. Muốn lấy ra tệp:

- **Trên web / app điện thoại**: mục "Xuất dữ liệu đo" (web) hoặc tab Lịch sử (điện thoại) → chọn khoảng ngày, loại dữ liệu (số đo, lệnh + ack + độ trễ, sự kiện, trực tuyến/ngoại tuyến, tóm tắt), định dạng CSV (có BOM, mở thẳng bằng Excel) hoặc JSON → Tải về. Mọi vai đều xuất được (quyền `view`); mỗi lần xuất ghi một dòng `export` vào nhật ký truy vết.
- **API**: `GET /api/export/<thiết bị>/<telemetry|commands|events|status|summary>?from=YYYY-MM-DD&to=YYYY-MM-DD&format=csv|json` (ngày theo giờ máy chủ, tối đa 366 ngày).
- **Dòng lệnh** (không cần chạy máy chủ, chỉ đọc CSDL): `node tools/export.js --dev esp32-01 --from 2026-12-18 --to 2026-12-19 --out ../demo_log/xuat` tạo sáu tệp: telemetry, events, status, commands, `summary.json` và `boots.csv`.

Bản xuất telemetry có thêm `boot`, `seq`, `replay`, `rain`, `buf_*` mà CSV theo ngày không có, nên đếm được số bản tin mất/trùng theo từng lần khởi động. `summary` tính min/trung bình/trung vị/p95/max của nhiệt độ, độ ẩm, RSSI và độ trễ lệnh.

### Chạy kiểm thử tự động

```sh
cd app
node --test test/*.test.js
```

## 3b. Ứng dụng di động (APK Android) và mô hình 3D

**Ứng dụng di động** nằm ở `/m/` (thư mục `app/public/m/`), là trang web dùng chung máy chủ (được APK Android bao lại bằng WebView), tài khoản, phân quyền, luồng SSE và API lệnh `/api/cmd` với trang web. Mọi lệnh vẫn phải được ESP32 ack đúng `cmd_id` mới hiện "Đã xác nhận", và máy chủ kiểm quyền từng lệnh (tài khoản chỉ xem nhận 403).

Bốn tab: **Tổng quan** (nhiệt/ẩm, mô hình 3D, bơm/quạt, cảnh báo), **Điều khiển** (bơm, quạt, đèn, chế độ tự động, khóa an toàn, buzzer), **Lịch sử** (biểu đồ 30 phút, lệnh và ack, nhật ký), **Tài khoản** (thiết bị, thông báo).

**App Android (APK)**: thư mục `android/` là vỏ WebView mở `/m/`, đóng sẵn CA công khai của nhóm nên điện thoại không phải cài CA; nhập địa chỉ máy chủ lần đầu. Cách build và cài: `docs/android.md`.

Mở trên điện thoại:

| Cách | Lệnh / thao tác | Cài như app, thông báo |
| --- | --- | --- |
| Cùng máy (thử nhanh) | mở `http://localhost:3000/m/` | có |
| Điện thoại Android qua cáp USB | bật gỡ lỗi USB, chạy `adb reverse tcp:3000 tcp:3000`, mở `http://localhost:3000/m/` trên điện thoại | có (localhost được coi là an toàn) |
| Điện thoại cùng Wi-Fi (APK) | `node tools/dev-all.js` (tự mở HTTPS cổng 3443 khi đã có chứng chỉ), cài APK, nhập `https://<IP-máy-tính>:3443` | có; APK nhúng sẵn CA của nhóm, xem [docs/android.md](docs/android.md) |
| Máy tính (Edge/Chrome) | mở `http://localhost:3000/` rồi bấm "Cài đặt" ở thanh địa chỉ | có (trang điều hành có manifest và service worker riêng, phạm vi `/`) |

> **Bảo mật:** cổng HTTPS 3443 nghe trên mọi giao diện mạng nên trang đăng nhập mở cho cả mạng LAN. Trước đó hãy đổi mật khẩu 3 tài khoản mặc định: đăng nhập `quan-tri`, mở thẻ **Quản lý tài khoản** (chỉ vai admin) để tạo tài khoản, chọn vai, đặt mật khẩu (tối thiểu 8 ký tự) hoặc xóa; không có đăng ký công khai. Dòng lệnh `node tools/user.js add <tên> <vai> <mật-khẩu-mới>` vẫn dùng được khi chưa có admin nào. Cổng HTTP 3000 vẫn chỉ nghe `127.0.0.1` (đặt `HTTPS_PORT=-1` để tắt hẳn HTTPS).

**Mô hình 3D** (`app/public/twin3d.js`) dùng Three.js r187 (MIT, đặt cục bộ trong `app/public/vendor/three/`, không tải từ CDN). Mô hình chuyển động theo telemetry thật: cánh quạt quay theo duty, hạt nước và ống tưới sáng khi bơm chạy, dải LED phát sáng/nháy, mực nước trong bình, màu kính và nền đổi theo nhiệt độ. Bấm vào từng bộ phận để xem thông tin mạch; có 4 góc nhìn. Cả trang web và app mobile dùng chung một mô-đun.

## 3c. Bảo mật MQTT: TLS + tài khoản + ACL

Broker tự viết có hai chế độ. **Chế độ an toàn** tự bật khi thư mục `mqtt_broker/` có đủ `tls/server.crt`, `tls/server.key`, `passwd` và `acl`:

- TLS 1.2+ ở cổng **8883**, chứng chỉ do CA riêng của nhóm cấp. Cổng TCP 1883 **tắt**; muốn dùng thì đặt `MQTT_PLAIN=1`, khi đó chỉ nghe ở `127.0.0.1`.
- Bắt buộc tên + mật khẩu (băm scrypt trong `passwd`). Sai 5 lần liên tiếp thì khóa địa chỉ 60 giây.
- ACL (`mqtt_broker/acl`, cú pháp như Mosquitto): mỗi thiết bị chỉ ghi nhánh của mình và chỉ đọc `cmd` của mình; `app` đọc dữ liệu và ghi `cmd`; `viewer` chỉ đọc. Không có quy tắc khớp thì **từ chối**. Last Will vào nhánh của thiết bị khác bị từ chối ngay lúc kết nối.
- Mọi lần từ chối được in ra và (nếu đặt `MQTT_LOG_FILE=<tệp>`) ghi vào tệp nhật ký, không chứa mật khẩu.

Thiết lập lần đầu:

```sh
node mqtt_broker/tools/setup-secure.js --host <IP-máy-tính-chạy-broker>   # CA + chứng chỉ + mật khẩu ngẫu nhiên + firmware/src/ca_cert.h
node mqtt_broker/broker.js                                                 # hoặc: node app/tools/dev-all.js
node mqtt_broker/tools/check-security.js --out demo_log/th08-tls-acl-check.md   # thử tấn công có kiểm soát, in bảng đạt/không đạt
```

- App và trình giả lập tự tìm CA và mật khẩu trong `mqtt_broker/` (hoặc dùng `MQTT_URL`, `MQTT_USER`, `MQTT_PASS`, `MQTT_CA`).
- Firmware: trong `firmware/src/secrets.h` đặt `MQTT_HOST` (đúng địa chỉ đã đưa vào `--host`), `MQTT_PORT 8883`, `MQTT_USER "esp32-01"`, `MQTT_PASS` lấy từ `mqtt_broker/accounts.local`. **Nạp lại ESP32** sau khi chạy setup lần đầu vì CA đã đổi. Đổi IP máy tính chỉ cần chạy lại setup với `--host` mới và khởi động lại broker (CA giữ nguyên, không cần nạp lại ESP32).
- Thêm thiết bị: `node mqtt_broker/tools/setup-secure.js add <tên>` rồi thêm quy tắc cho tên đó vào `mqtt_broker/acl`.
- **Không đưa lên Git**: `tls/*.key`, `passwd`, `accounts.local`, `firmware/src/secrets.h` (đã có trong `.gitignore`). `tls/ca.crt` và `firmware/src/ca_cert.h` là công khai.
- Chưa có: bản tin MQTT không được ký/mã hóa ở tầng ứng dụng, chưa có thu hồi chứng chỉ (CRL), ESP32 đã kết nối TLS 8883 thành công trên phần cứng thật (cổng COM3, ngày 18–19/12/2026), nhưng ca kiểm thử CA sai / tài khoản sai trên ESP32 chưa làm.

## 4. Các chức năng chính

1. **Đo nhiệt độ & độ ẩm (DHT11)**: Đọc định kỳ, phát hiện mã lỗi (`E1 I2C`, `E2 DHT11`, `E3 Ngoài dải`), hiển thị trên LCD 16x2 (dòng 1: `T:28.7C H:64%`, dòng 2: `Mua:KHO Bom:DUNG`), lưu SQLite + CSV theo ngày, vẽ biểu đồ 30 phút.
2. **Điều khiển hệ thống đèn**:
   - Đèn LED Đỏ (`LED_R`) & LED Xanh (`LED_G`), số chân xem bảng ở mục 1.
   - Dải LED chiếu sáng (`ARRAY_LED3/4`) với 3 chế độ: **Tắt / Bật / Nháy**.
   - Chế độ tự động tại ESP32 theo ngưỡng nhiệt độ (`th`).
3. **Điều khiển Máy bơm (Motor 1) & Quạt thông gió (Motor 2)**:
   - Máy bơm có máy trạng thái an toàn `DUNG / CHAY / LOI`, cấu hình `duty` (%), thời gian chạy tối đa (`lim`), thời gian nghỉ (`cd`), kích khởi động (`kick`).
   - Quạt thông gió (Motor 2) điều chỉnh tốc độ PWM 0–100%.
4. **Luật tự động & An toàn**:
   - Luật trên server (`rules.js`): Tự động bật quạt / LED xanh khi `t >= 30°C`, tắt khi `t <= 28°C` (dải trễ 2°C chống bật/tắt liên tục), gia hạn `lease` 90s.
   - **Khóa an toàn (`lock`)**: Dừng bơm, tắt tải tự động, từ chối mọi lệnh tự động; chỉ tài khoản `admin` được mở khóa.
5. **Hiệu chuẩn cảm biến**: thẻ "Hiệu chuẩn cảm biến" trên web (chỉ `admin`) đối chiếu số thô của DHT11 với nhiệt kế/ẩm kế chuẩn rồi bù độ lệch (`calT` ±10 °C, `calH` ±30 %). Độ lệch lưu trong NVS của ESP32 nên còn sau khi mất điện; telemetry có trường `cal`, bản xuất dữ liệu có thêm `t_raw`, `h_raw`, `cal_t`, `cal_h` để vẫn giữ được số thô làm bằng chứng. Gửi tay: `{"calT":-0.8,"calH":-6}`; xóa: `{"calT":0,"calH":0}`. DHT11 sai số danh định ±2 °C và ±5 %RH nên chỉ bù được độ lệch cố định, không sửa được nhiễu.
6. **Tin cậy & Chịu lỗi**:
   - Vòng lệnh có `cmd_id` & `ack` (`pending -> applied | rejected | duplicate | timeout`).
   - Bộ đệm vòng 30 bản ghi khi mất kết nối mạng và tự gửi bù (`replay: 1`) khi có mạng trở lại.
   - Bản sao số 2.5D/3D trực quan hóa trạng thái đèn, dải LED, quạt quay, nước tưới và thông số nhiệt ẩm theo thời gian thực.

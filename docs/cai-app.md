# Cài Nhà kính IoT như một app (điện thoại và máy tính)

App là PWA: cài từ trình duyệt, có biểu tượng riêng và mở toàn màn hình. App chỉ là bảng điều khiển; broker và máy chủ vẫn chạy trên máy tính, điện thoại phải vào được máy đó qua Wi-Fi.

## 1. Máy tính (Windows)

1. Chạy hệ thống: `cd app; node tools/dev-all.js`.
2. Mở `http://localhost:3000/` bằng Edge hoặc Chrome.
3. Bấm biểu tượng "Cài đặt" ở cuối thanh địa chỉ (hoặc menu ⋯ → Ứng dụng → Cài đặt trang này làm ứng dụng).

`localhost` được trình duyệt coi là an toàn nên không cần HTTPS. App cài xong mở cửa sổ riêng, phạm vi `/`. Máy chủ vẫn phải đang chạy.

## 2. Điện thoại cùng Wi-Fi

### 2.1. Chuẩn bị trên máy tính (một lần cho mỗi mạng)

1. Xem IP Wi-Fi của máy tính: `ipconfig` (dòng IPv4 của Wi-Fi).
2. Cấp lại chứng chỉ máy chủ kèm IP đó (CA giữ nguyên, firmware không phải nạp lại vì CA):

   ```powershell
   node mqtt_broker/tools/setup-secure.js --host <IP-máy-tính>
   ```

3. Đổi mật khẩu các tài khoản web mặc định (`node app/tools/user.js add <tên> <vai> <mật-khẩu-mới>`), vì cổng HTTPS mở cho cả mạng LAN.
4. Chạy `node tools/dev-all.js` trong `app/`. Dòng "Giao dien qua mang (HTTPS)" in sẵn các địa chỉ dạng `https://<IP>:3443/m/`.
5. Lần đầu Windows hỏi tường lửa cho `node.exe`: chọn mạng riêng tư (Private). Nếu bị chặn, mở PowerShell quản trị và chạy:

   ```powershell
   New-NetFirewallRule -DisplayName "Nha kinh HTTPS 3443" -Direction Inbound -Protocol TCP -LocalPort 3443 -Profile Private -Action Allow
   ```

### 2.2. Cho điện thoại tin CA của nhóm (một lần cho mỗi điện thoại)

CA là chứng chỉ công khai (`mqtt_broker/tls/ca.crt`), không chứa khóa bí mật. Tải về từ `https://<IP-máy-tính>:3443/ca.crt` (trình duyệt sẽ cảnh báo vì chưa tin CA: chọn tiếp tục) hoặc chép tệp `ca.crt` sang điện thoại.

- **Android:** Cài đặt → Bảo mật → Mã hóa & thông tin xác thực → Cài đặt chứng chỉ → Chứng chỉ CA, chọn tệp vừa tải (tên menu khác nhau tùy hãng). Chrome tin CA do người dùng cài.
- **iPhone:** mở tệp trong Safari, chọn Cho phép tải hồ sơ, vào Cài đặt → Đã tải về hồ sơ → Cài đặt; sau đó Cài đặt → Cài đặt chung → Giới thiệu → Cài đặt tin cậy chứng nhận → bật tin cậy cho "SmartGreenhouse IoT Lab CA".

### 2.3. Cài app

- **Android (Chrome):** mở `https://<IP-máy-tính>:3443/m/` → menu ⋮ → Cài đặt ứng dụng (hoặc Thêm vào màn hình chính).
- **iPhone (Safari):** mở địa chỉ trên → nút Chia sẻ → Thêm vào MH chính.

Đăng nhập bằng tài khoản web (viewer chỉ xem, operator điều khiển, admin cấu hình).

## 3. Khi đổi mạng hoặc IP đổi

Chứng chỉ ghi IP máy chủ. Mạng khác hoặc IP mới thì trình duyệt báo chứng chỉ không khớp: làm lại bước 2.1 (hai lệnh đầu), không phải cài lại CA trên điện thoại. ESP32 cũng vậy: sửa `MQTT_HOST` trong `firmware/src/secrets.h` rồi nạp lại.

## 4. Giới hạn

- Máy tính chạy broker và máy chủ phải đang bật; điện thoại ngoài Wi-Fi đó không vào được (muốn vậy cần VPN kiểu Tailscale hoặc máy chủ đặt trên mạng ngoài).
- Chưa có thông báo đẩy khi app đóng; thông báo chỉ hiện khi app đang mở.
- iPhone chỉ cài được dạng PWA; app iOS thật cần máy Mac.

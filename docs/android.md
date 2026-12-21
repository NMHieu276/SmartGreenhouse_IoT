# App Android (APK)

Thư mục `android/` là một vỏ Android tối giản: một `WebView` mở trang `/m/` của máy chủ, nên đăng nhập, phân quyền, lệnh có ack, bản sao số 3D và xuất dữ liệu giống hệt app web/PWA. Không có thư viện ngoài (chỉ Android Gradle Plugin lúc build).

Điểm riêng của vỏ này:
- **Tin CA của nhóm sẵn**: lúc build, `mqtt_broker/tls/ca.crt` (công khai) được chép vào `res/raw` và khai báo trong `network_security_config.xml`. Điện thoại không phải cài CA bằng tay. `ca.key` không bao giờ vào APK.
- **Không bỏ qua lỗi chứng chỉ**: sai IP hoặc sai CA thì app báo lỗi và dừng.
- **Nhập địa chỉ máy chủ** lần đầu (ví dụ `https://192.168.1.101:3443`); đổi sau ở tab Tài khoản, nút "Đổi địa chỉ máy chủ".
- **Xuất dữ liệu**: tệp CSV/JSON được lưu vào `Download/NhaKinh/` (WebView không tải được `blob:` nên có cầu `GhsAndroid.save`).
- HTTP thường chỉ cho phép tới `10.0.2.2` và `localhost` (máy ảo), không cho địa chỉ khác.
- Yêu cầu Android 10 trở lên (`minSdk 29`).

## Build

Cần JDK 17+ (Android Studio có sẵn JBR), Android SDK (platform 35, build-tools 35) và đã chạy `node mqtt_broker/tools/setup-secure.js --host <IP máy chủ>` để có CA.

```sh
cd android
./gradlew assembleDebug        # Windows: gradlew.bat assembleDebug
```

APK nằm ở `android/app/build/outputs/apk/debug/app-debug.apk`. Đây là bản ký bằng khóa debug: cài thẳng được (bật "cài từ nguồn không xác định"), không dùng để đưa lên cửa hàng.

Chứng chỉ máy chủ gắn với IP: đổi mạng thì cấp lại cert (`setup-secure.js --host <IP mới>`). CA giữ nguyên nên không cần build lại APK, chỉ cần nhập IP mới trong app.

### Lưu ý khi build trên Windows

- Android Gradle Plugin từ chối đường dẫn có ký tự không phải ASCII (ví dụ thư mục `Tài liệu`). Cách không đụng vào dự án: gán ổ ảo rồi build từ đó, xong thì gỡ.

```sh
subst Z: "D:\đường\dẫn\SmartGreenhouse_IoT"
cd Z:\android && gradlew.bat assembleDebug
subst Z: /d
```

- Trỏ SDK bằng `android/local.properties` (không đưa lên Git): `sdk.dir=D\:\\Android\\Sdk`. Bản đã build ngày 2026-12-21 dùng JDK 21, Gradle 8.13, AGP 8.7.3, platform 35, build-tools 35.0.0.
- Bản đã build được chép sẵn thành `android/SmartGreenhouse-debug.apk` (không đưa lên Git). Nó chỉ đúng với CA hiện có trong `mqtt_broker/tls/`: nếu cấp lại CA thì phải build lại APK.

## Cài lên điện thoại

Chép `app-debug.apk` sang điện thoại, hoặc `adb install -r app-debug.apk`. Máy chủ phải chạy bằng `node app/tools/dev-all.js` (tự mở HTTPS cổng 3443 khi đã có chứng chỉ) và điện thoại cùng Wi-Fi; mở cổng 3443 trong tường lửa (lần đầu Windows hỏi thì chọn mạng riêng tư; nếu bị chặn, chạy trong PowerShell quản trị: `New-NetFirewallRule -DisplayName "Nha kinh HTTPS 3443" -Direction Inbound -Protocol TCP -LocalPort 3443 -Profile Private -Action Allow`). Khi đổi mạng hoặc IP đổi, cấp lại chứng chỉ máy chủ bằng `node mqtt_broker/tools/setup-secure.js --host <IP-máy-tính>` (CA giữ nguyên nên không phải build lại APK) và đổi mật khẩu web mặc định trước khi mở cổng.

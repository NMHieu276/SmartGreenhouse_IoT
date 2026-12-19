#pragma once
// Sao chép file này thành secrets.h (file đó nằm trong .gitignore) rồi điền thông tin của bạn.
#define STA_SSID   "TEN_WIFI"
#define STA_PASS   "MAT_KHAU_WIFI"

// Broker MQTT qua TLS. MQTT_HOST phải là địa chỉ ghi trong chứng chỉ máy chủ:
// nếu đổi IP máy tính, chạy lại: node mqtt_broker/tools/setup-secure.js --host <IP-mới>  (CA giữ nguyên, không cần nạp lại ca_cert.h)
#define MQTT_HOST  "192.168.1.10"   // IPv4 máy tính chạy broker (xem bằng lệnh ipconfig)
#define MQTT_PORT  8883
#define MQTT_USER  "esp32-01"
#define MQTT_PASS  "LAY_TRONG_mqtt_broker/accounts.local"

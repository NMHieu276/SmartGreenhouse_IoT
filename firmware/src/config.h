#pragma once
// ===== Chọn cấu hình phần cứng =====
//   1 = Kit thực tế tại phòng Lab (theo GreenHouse_IoT-main / sodo.md / BAI6-10.md):
//       Bơm GPIO 15/17 (kích mức thấp: HIGH = tắt, LOW = chạy),
//       I2C Uno/LCD SDA=33 SCL=32, DHT11 trực tiếp GPIO 14, LED R/G=26/27, Array=12/13, Buzzer=21
//   0 = Theo schematic PDF trang 4 (TH01):
//       Bơm GPIO 32/33, Quạt 18/19, I2C 21/22, DHT 23, LED R/G=25/26, Array=14/13, Buzzer=27
#define BOARD_PROFILE_LAB_KIT 1

#if BOARD_PROFILE_LAB_KIT
  #define PIN_DHT         14   // DATA_RH theo sodo.md (tự thử Uno I2C 0x08 trước, nếu không có thì đọc GPIO 14)
  #define PIN_I2C_SDA     33   // SDA bus I2C (Uno A4 + LCD 16x2)
  #define PIN_I2C_SCL     32   // SCL bus I2C (Uno A5 + LCD 16x2)
  #define UNO_I2C_ADDR    0x08

  #define PIN_LED_R       26
  #define PIN_LED_G       27
  #define PIN_ARRAY_LED3  12   // LED_ARRAY chân 12 hoặc 13
  #define PIN_ARRAY_LED4  13

  #define PIN_PUMP_A      15   // Giữ LOW
  #define PIN_PUMP_B      17   // Kích mức thấp: HIGH = TẮT BƠM, LOW = CHẠY BƠM
  #define PUMP_ACTIVE_LOW 1

  #define PIN_FAN_A       18   // Quạt tùy chọn (nếu có)
  #define PIN_FAN_B       19
  #define PIN_BUZZER      21
#else
  #define PIN_DHT         23
  #define PIN_I2C_SDA     21
  #define PIN_I2C_SCL     22
  #define UNO_I2C_ADDR    0x08

  #define PIN_LED_R       25
  #define PIN_LED_G       26
  #define PIN_ARRAY_LED3  14
  #define PIN_ARRAY_LED4  13

  #define PIN_PUMP_A      32
  #define PIN_PUMP_B      33
  #define PUMP_ACTIVE_LOW 0

  #define PIN_FAN_A       18
  #define PIN_FAN_B       19
  #define PIN_BUZZER      27
#endif

#define LCD_WELCOME     "Welcome to BCSE!"
#define PIN_BUTTON      4    // Nút nhấn ngắt ngoài (INPUT_PULLUP nối GND)
#define BLINK_MS        500  // Chu kỳ nháy dải LED (ms)

// ===== WiFi & mDNS =====
#define AP_SSID   "NhaKinh-ESP32"
#define AP_PASS   "12345678"
#define MDNS_NAME "nhakinh"
#include "secrets.h"

// ===== Kênh PWM LEDC & Tham số an toàn bơm =====
#define CH_BUZZER       0
#define CH_PUMP         2
#define CH_FAN          3
#define PUMP_PWM_HZ     100
#define PUMP_PWM_BITS   10
#define KICK_MS         300
#define RUN_LIMIT_S     15
#define COOLDOWN_S      10
#define HOLD_MAX_S      600  // trần thời gian của lệnh chạy liên tục (start_hold): hết thì tự dừng rồi nghỉ COOLDOWN_S
#define HOLD_ORPHAN_S   60   // chạy liên tục mà mất liên lạc (MQTT rớt, không có lệnh từ USB/web) quá ngần này giây thì tự dừng
#define FAULT_HOLD_MS   3000

// ===== Giao tiếp USB Serial & MQTT =====
#define USB_SERIAL_BAUD 115200
#define MQTT_DEVICE     "esp32-01"
#define MQTT_BASE       "vju/nhakinh/"
#define TELE_MS         5000
#define MQTT_RETRY_MS   10000

// ===== Tin cậy & bộ đệm mất mạng =====
#define DEDUP_N         16
#define FAN_LEASE_S     90
#define BUF_N           30

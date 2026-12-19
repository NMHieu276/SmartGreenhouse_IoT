#pragma once
#include <Arduino.h>
#include <Wire.h>

// Driver nhẹ cho LCD 16x2 I2C (PCF8574) không cần cài thêm thư viện
namespace lcd {
  inline uint8_t addr = 0;

  inline void write4(uint8_t val) {
    Wire.beginTransmission(addr);
    Wire.write(val | 0x08); // Backlight ON
    Wire.endTransmission();
    Wire.beginTransmission(addr);
    Wire.write(val | 0x08 | 0x04); // EN high
    Wire.endTransmission();
    delayMicroseconds(1);
    Wire.beginTransmission(addr);
    Wire.write((val | 0x08) & ~0x04); // EN low
    Wire.endTransmission();
    delayMicroseconds(40);
  }

  inline void send(uint8_t val, uint8_t mode) {
    write4((val & 0xF0) | mode);
    write4(((val << 4) & 0xF0) | mode);
  }

  inline void cmd(uint8_t c) { send(c, 0); }
  inline void data(uint8_t d) { send(d, 1); }

  inline bool begin() {
    const uint8_t addrs[] = {0x27, 0x3F, 0x20, 0x26};
    for (uint8_t a : addrs) {
      Wire.beginTransmission(a);
      if (Wire.endTransmission() == 0) { addr = a; break; }
    }
    if (!addr) return false;
    delay(40);
    write4(0x30); delay(5);
    write4(0x30); delayMicroseconds(150);
    write4(0x30);
    write4(0x20); // 4-bit mode
    cmd(0x28);    // 2 dòng, 5x8
    cmd(0x0C);    // Bật hiển thị, tắt con trỏ
    cmd(0x06);    // Tự tăng địa chỉ
    cmd(0x01);    // Xóa màn hình
    delay(2);
    return true;
  }

  inline void line(uint8_t row, const char *txt) {
    if (!addr) return;
    cmd(row == 0 ? 0x80 : 0xC0);
    for (int i = 0; i < 16; i++) {
      char c = txt[i];
      if (!c) {
        while (i++ < 16) data(' ');
        break;
      }
      data((uint8_t)c);
    }
  }
}

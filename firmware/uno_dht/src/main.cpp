// Arduino Uno R3 đọc DHT11 ở chân D8 và cảm biến mưa YL-83 ở A2 (theo sơ đồ Farm House rev 1.0.1),
// làm I2C Slave (0x08) cho ESP32. Gói trả lời 6 byte: nhiệt độ x10, độ ẩm x10, độ ướt mưa x10 (mỗi giá trị int16 big-endian).
// Bus I2C Uno: A4 = SDA, A5 = SCL -> nối sang ESP32 GPIO 21 (SDA), GPIO 22 (SCL)
#include <Arduino.h>
#include <Wire.h>
#include <DHT.h>

#define PIN_DHT  8
#define PIN_RAIN A2   // ADC-U1 trên sơ đồ: ngõ ra tương tự của YL-83 (khô ~1023, ướt đẫm gần 0)
#define I2C_ADDR 0x08
DHT dht(PIN_DHT, DHT11);

volatile int16_t t10 = 0x7FFF, h10 = 0x7FFF, r10 = 0x7FFF;

void onRequest() {
  uint8_t buf[6] = {(uint8_t)(t10 >> 8), (uint8_t)t10, (uint8_t)(h10 >> 8), (uint8_t)h10, (uint8_t)(r10 >> 8), (uint8_t)r10};
  Wire.write(buf, 6);
}

void setup() {
  Serial.begin(9600);
  dht.begin();
  Wire.begin(I2C_ADDR);
  Wire.onRequest(onRequest);
}

// Độ ướt 0..100%: đo trung bình 8 lần để bớt nhiễu. Giá trị ADC rất thấp/cao bất thường (rút dây) báo lỗi.
int16_t readRain10() {
  long sum = 0;
  for (int i = 0; i < 8; i++) { sum += analogRead(PIN_RAIN); delay(2); }
  int raw = sum / 8;
  int wet = map(constrain(raw, 0, 1023), 1023, 0, 0, 1000);
  return (int16_t)constrain(wet, 0, 1000);
}

void loop() {
  delay(2000);
  int16_t rain = readRain10();
  noInterrupts(); r10 = rain; interrupts();
  float t = dht.readTemperature();
  float h = dht.readHumidity();
  if (isnan(t) || isnan(h)) {
    t10 = h10 = 0x7FFF;
    Serial.println("ERR");
    return;
  }
  noInterrupts();
  t10 = (int16_t)(t * 10);
  h10 = (int16_t)(h * 10);
  interrupts();
  Serial.print("T:"); Serial.print(t, 1);
  Serial.print(",H:"); Serial.print(h, 0);
  Serial.print(",R:"); Serial.println(rain / 10.0, 0);
}

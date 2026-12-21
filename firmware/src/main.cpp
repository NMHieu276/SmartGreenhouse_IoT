// SmartGreenhouse_IoT — Firmware ESP32 (Farm House Rev 1.0.1)
// Cảm biến DHT11 (GPIO 23 hoặc Uno I2C 0x08), LED Đỏ/Xanh, Dải LED 3 & 4 (tắt/bật/nháy),
// Máy bơm Motor 1 (FSM DUNG/CHAY/LOI + PWM), Quạt Motor 2 (PWM), Buzzer, LCD 16x2 I2C, MQTT + Web Local.
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WebServer.h>
#include <Wire.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <vector>
#include "config.h"
#include "ca_cert.h"   // CA của broker, sinh bởi mqtt_broker/tools/setup-secure.js
#include "lcd.h"
#include "melodies.h"
#include "webpage.h"

// Hỗ trợ cả Arduino-ESP32 Core 2.x và 3.x/4.x cho LEDC PWM
#if ESP_ARDUINO_VERSION_MAJOR >= 3
static inline void pwmInitPin(uint8_t pin, uint8_t ch, uint32_t hz, uint8_t bits) {
  ledcAttachChannel(pin, hz, bits, ch);
}
static inline void pwmDetachPin(uint8_t pin) {
  ledcDetach(pin);
}
static inline void pwmWritePin(uint8_t pin, uint8_t /*ch*/, uint32_t duty) {
  ledcWrite(pin, duty);
}
static inline void pwmTonePin(uint8_t pin, uint8_t /*ch*/, uint32_t freq) {
  ledcWriteTone(pin, freq);
}
#else
static inline void pwmInitPin(uint8_t pin, uint8_t ch, uint32_t hz, uint8_t bits) {
  ledcSetup(ch, hz, bits);
  ledcAttachPin(pin, ch);
}
static inline void pwmDetachPin(uint8_t pin) {
  ledcDetachPin(pin);
}
static inline void pwmWritePin(uint8_t /*pin*/, uint8_t ch, uint32_t duty) {
  ledcWrite(ch, duty);
}
static inline void pwmTonePin(uint8_t /*pin*/, uint8_t ch, uint32_t freq) {
  ledcWriteTone(ch, freq);
}
#endif

WebServer server(80);
Preferences prefs;
WiFiClientSecure wifiNet;     // MQTT qua TLS: xác minh chứng chỉ broker bằng CA của nhóm (ca_cert.h)
PubSubClient mqtt(wifiNet);
DHT dht(PIN_DHT, DHT11);

// ===== Tham số lệnh dùng chung giữa Web và MQTT =====
struct CmdArgs {
  virtual int count() = 0;
  virtual String key(int i) = 0;
  virtual String val(int i) = 0;
  bool has(const char *k) { for (int i = 0; i < count(); i++) if (key(i) == k) return true; return false; }
  String get(const char *k) { for (int i = 0; i < count(); i++) if (key(i) == k) return val(i); return ""; }
};
struct WebArgs : CmdArgs {
  int count() override { return server.args(); }
  String key(int i) override { return server.argName(i); }
  String val(int i) override { return server.arg(i); }
};
struct JsonArgs : CmdArgs {
  std::vector<String> k, v;
  int count() override { return k.size(); }
  String key(int i) override { return k[i]; }
  String val(int i) override { return v[i]; }
};

// ===== Trạng thái hệ thống =====
float temperature = NAN, humidity = NAN;   // số đo ĐÃ hiệu chỉnh (raw + calT/calH)
float calT = 0, calH = 0;                  // độ lệch bù cho DHT11 (°C, %RH), lưu trong NVS để giữ khi mất điện
bool ledR = false, ledG = false;
int ledArray = 0;          // 0 = tắt, 1 = bật, 2 = nháy
int fanDuty = 0;           // Quạt Motor 2 (0..100%)
bool autoMode = false;
float tempThreshold = 30.0;
uint16_t bootNo = 0;

char lastRej[96] = "";
bool safeLock = false;
bool fanAuto = false;
unsigned long fanLeaseUntil = 0;
float testTemp = NAN;
bool simFault = false;

void rejectCmd(const char *fmt, ...) {
  va_list ap; va_start(ap, fmt); vsnprintf(lastRej, sizeof(lastRej), fmt, ap); va_end(ap);
}

// ===== MQTT & Event helper =====
const String TOPIC = String(MQTT_BASE) + MQTT_DEVICE;
bool teleNow = false;
uint32_t mqttRx = 0, seqNo = 0;
uint32_t telePeriod = TELE_MS;
unsigned long outageUntil = 0;

void logEvent(char lv, const char *fmt, ...) {
  char msg[128];
  va_list ap; va_start(ap, fmt); vsnprintf(msg, sizeof(msg), fmt, ap); va_end(ap);
  unsigned long ms = millis();
  char buf[220];
  snprintf(buf, sizeof(buf), "{\"lv\":\"%c\",\"boot\":%u,\"ms\":%lu,\"msg\":\"%s\"}", lv, bootNo, ms, msg);
  Serial.printf("@EVT %s\n", buf);
  if (mqtt.connected()) {
    mqtt.publish((TOPIC + "/event").c_str(), buf);
  }
}

// ===== Buzzer non-blocking =====
const Note *song = nullptr;
int songLen = 0, songIdx = 0, songId = -1;
unsigned long noteEnd = 0;
bool inGap = false;

void playSong(int id) {
  if (id < 0 || id >= SONG_COUNT) return;
  song = SONGS[id].notes; songLen = SONGS[id].len; songIdx = 0; songId = id; noteEnd = 0; inGap = true;
}
void stopSong() { song = nullptr; songId = -1; pwmTonePin(PIN_BUZZER, CH_BUZZER, 0); }
void updateSong() {
  if (!song || millis() < noteEnd) return;
  if (!inGap) {
    pwmTonePin(PIN_BUZZER, CH_BUZZER, 0);
    inGap = true;
    noteEnd = millis() + song[songIdx].ms / 8;
    songIdx++;
    return;
  }
  if (songIdx >= songLen) { stopSong(); return; }
  pwmTonePin(PIN_BUZZER, CH_BUZZER, song[songIdx].freq);
  noteEnd = millis() + song[songIdx].ms;
  inGap = false;
}

// ===== Đầu ra Đèn & Quạt =====
void applyOutputs() {
  digitalWrite(PIN_LED_R, ledR ? HIGH : LOW);
  digitalWrite(PIN_LED_G, ledG ? HIGH : LOW);
  if (ledArray != 2) {
    int level = ledArray == 1 ? HIGH : LOW;
    digitalWrite(PIN_ARRAY_LED3, level);
    digitalWrite(PIN_ARRAY_LED4, level);
  }
  digitalWrite(PIN_FAN_A, LOW);
  const uint32_t top = (1 << PUMP_PWM_BITS) - 1;
  pwmWritePin(PIN_FAN_B, CH_FAN, (uint32_t)fanDuty * top / 100);
}

void updateBlink() {
  static unsigned long last = 0;
  static bool on = false;
  if (ledArray != 2 || millis() - last < BLINK_MS) return;
  last = millis();
  on = !on;
  digitalWrite(PIN_ARRAY_LED3, on ? HIGH : LOW);
  digitalWrite(PIN_ARRAY_LED4, on ? HIGH : LOW);
}

// ===== Đọc cảm biến DHT11 (trực tiếp hoặc Uno I2C 0x08) =====
enum { E_OK = 0, E_I2C = 1, E_DHT = 2, E_RANGE = 3 };
const char *ERR_TXT[] = {
  "OK",
  "E1 I2C: Uno khong phan hoi (0x08)",
  "E2 DHT11: doc loi",
  "E3 Ngoai dai do DHT11 (0-50C, 0-100%)"
};
int sensCode = E_OK;

int checkRange(int16_t t, int16_t h) {
  return (t < 0 || t > 500 || h < 0 || h > 1000) ? E_RANGE : E_OK;
}

int16_t rain10 = 0x7FFF;  // độ ướt YL-83 x10 (0..1000); 0x7FFF = chưa có (Uno cũ hoặc không nối)

int readSensorRaw(int16_t &t, int16_t &h) {
  t = h = 0x7FFF;
  rain10 = 0x7FFF;
  if (simFault) return E_DHT;
  // 1. Thử đọc qua Arduino Uno I2C (0x08) trước
  int got = Wire.requestFrom(UNO_I2C_ADDR, 6);
  if (got >= 4) {
    uint8_t b[6] = {0, 0, 0xFF, 0xFF, 0x7F, 0xFF};
    for (int i = 0; i < got && i < 6; i++) b[i] = Wire.read();
    t = (int16_t)(b[0] << 8 | b[1]);
    h = (int16_t)(b[2] << 8 | b[3]);
    int16_t r = got >= 6 ? (int16_t)(b[4] << 8 | b[5]) : (int16_t)0x7FFF;
    rain10 = (r >= 0 && r <= 1000) ? r : (int16_t)0x7FFF;
    if (t != 0x7FFF && h != 0x7FFF) return checkRange(t, h);
  }
  // 2. Dự phòng: đọc trực tiếp DHT11 trên PIN_DHT
  float ft = dht.readTemperature();
  float fh = dht.readHumidity();
  if (isnan(ft) || isnan(fh)) return E_DHT;
  t = (int16_t)lroundf(ft * 10);
  h = (int16_t)lroundf(fh * 10);
  return checkRange(t, h);
}

void updateSensor() {
  static unsigned long last = 0;
  static int fails = 0;
  if (millis() - last < 2000) return;
  last = millis();
  int16_t t, h;
  sensCode = readSensorRaw(t, h);
  if (!isnan(testTemp) && !simFault) {
    t = (int16_t)lroundf(testTemp * 10);
    if (sensCode != E_OK) h = 0x7FFF;
    sensCode = E_OK;
  }
  bool ok = sensCode == E_OK;
  bool testOn = !isnan(testTemp) && !simFault;       // số đo thử nghiệm không bị cộng độ lệch
  float ct = testOn ? 0.0f : calT, ch = testOn ? 0.0f : calH;
  if (ok && h == 0x7FFF) { temperature = t / 10.0 + ct; humidity = NAN; }
  else if (ok) { temperature = t / 10.0 + ct; humidity = constrain(h / 10.0 + ch, 0.0, 100.0); }
  fails = ok ? 0 : fails + 1;
  if (fails >= 5) temperature = humidity = NAN;
  if (!ok) return;

  if (autoMode) {
    if (temperature >= tempThreshold) ledR = true;
    else if (temperature <= tempThreshold - 1.0) ledR = false;
    ledG = !ledR;
    fanDuty = ledG ? 80 : 0;
    applyOutputs();
  }
}

// ===== Máy trạng thái Máy bơm Motor 1 (DUNG / CHAY / LOI) =====
enum { ST_STOP = 0, ST_RUN = 1, ST_FAULT = 2 };
const char *ST_NAME[] = {"DUNG", "CHAY", "LOI"};
int pst = ST_STOP;
int duty = 60;
uint32_t runLimit = RUN_LIMIT_S, cooldown = COOLDOWN_S, kickMs = KICK_MS;
unsigned long stSince = 0, coolUntil = 0, kickUntil = 0;
int cmdReq = 0, outDuty = -1;   // cmdReq: 1 = chay theo gio, 2 = dung, 3 = chay lien tuc (khong tu dung)
bool holdRun = false;            // true khi dang chay lien tuc: bo qua gioi han runLimit (nhung van bi chan boi HOLD_MAX_S / HOLD_ORPHAN_S)
unsigned long lastLinkMs = 0;    // lan cuoi con lien lac voi nguoi dieu khien: MQTT dang noi hoac vua nhan lenh tu USB/web
char badCmd[48] = "";
char stMsg[110] = "Khoi dong: tai tat (DUNG)";

void pumpWrite(int pct) {
  static bool pwmOn = false;
  digitalWrite(PIN_PUMP_A, LOW);
  if (pct <= 0) {
    if (pwmOn) { pwmDetachPin(PIN_PUMP_B); pwmOn = false; }
    pinMode(PIN_PUMP_B, OUTPUT);
    digitalWrite(PIN_PUMP_B, PUMP_ACTIVE_LOW ? HIGH : LOW);
    return;
  }
  const uint32_t top = (1 << PUMP_PWM_BITS) - 1;
  uint32_t rawDuty = (uint32_t)pct * top / 100;
  if (!pwmOn) {
    pwmInitPin(PIN_PUMP_B, CH_PUMP, PUMP_PWM_HZ, PUMP_PWM_BITS);
    pwmOn = true;
  }
  pwmWritePin(PIN_PUMP_B, CH_PUMP, PUMP_ACTIVE_LOW ? (top - rawDuty) : rawDuty);
}

void setPumpState(int s, const char *fmt, ...) {
  char why[80];
  va_list ap; va_start(ap, fmt); vsnprintf(why, sizeof(why), fmt, ap); va_end(ap);
  snprintf(stMsg, sizeof(stMsg), "%s -> %s: %s", ST_NAME[pst], ST_NAME[s], why);
  logEvent(s == ST_FAULT ? 'E' : 'I', "FSM %s", stMsg);
  pst = s;
  if (s != ST_RUN) holdRun = false;
  stSince = millis();
}

void rejectPump(const char *fmt, ...) {
  char why[80];
  va_list ap; va_start(ap, fmt); vsnprintf(why, sizeof(why), fmt, ap); va_end(ap);
  strlcpy(lastRej, why, sizeof(lastRej));
  snprintf(stMsg, sizeof(stMsg), "Giu %s, tu choi: %s", ST_NAME[pst], why);
  logEvent('W', "FSM %s", stMsg);
}

void updatePumpFSM() {
  unsigned long now = millis();
  bool sensOk = sensCode == E_OK && !isnan(temperature);
  const char *sensTxt = sensCode == E_OK ? "chua co du lieu cam bien" : ERR_TXT[sensCode];

  bool sensBad = sensCode != E_OK, runBad = pst == ST_RUN && badCmd[0];
  if (pst != ST_FAULT && (sensBad || runBad)) {
    if (pst == ST_RUN) coolUntil = now + cooldown * 1000UL;
    if (runBad) { setPumpState(ST_FAULT, "lenh sai '%s'", badCmd); badCmd[0] = 0; }
    else setPumpState(ST_FAULT, "%s", sensTxt);
    cmdReq = 0;
  } else if (pst == ST_RUN && !holdRun && now - stSince >= runLimit * 1000UL) {
    coolUntil = now + cooldown * 1000UL;
    setPumpState(ST_STOP, "het gio %lus, nghi %lus", runLimit, cooldown);
  } else if (pst == ST_RUN && holdRun && now - stSince >= HOLD_MAX_S * 1000UL) {
    coolUntil = now + cooldown * 1000UL;
    setPumpState(ST_STOP, "chay lien tuc het tran %lus, nghi %lus", (unsigned long)HOLD_MAX_S, cooldown);
  } else if (pst == ST_RUN && holdRun && now - lastLinkMs >= HOLD_ORPHAN_S * 1000UL) {
    coolUntil = now + cooldown * 1000UL;
    setPumpState(ST_STOP, "mat lien lac %lus, tu dung", (unsigned long)HOLD_ORPHAN_S);
  } else if (pst == ST_FAULT && sensOk && now - stSince >= FAULT_HOLD_MS) {
    long left = (long)(coolUntil - now);
    if (left > 0) setPumpState(ST_STOP, "het loi, con nghi %lds", (left + 999) / 1000);
    else setPumpState(ST_STOP, "het loi");
  }

  if (badCmd[0]) { rejectPump("lenh sai '%s'", badCmd); badCmd[0] = 0; cmdReq = 0; }
  if (cmdReq == 2) {
    if (pst == ST_RUN) setPumpState(ST_STOP, "lenh dung");
  } else if (cmdReq == 1 || cmdReq == 3) {
    long coolLeft = (long)(coolUntil - now);
    if (safeLock) rejectPump("dang khoa an toan");
    else if (pst == ST_FAULT) rejectPump("dang LOI");
    else if (pst == ST_RUN) rejectPump("dang CHAY");
    else if (coolLeft > 0) rejectPump("dang nghi, con %lds", (coolLeft + 999) / 1000);
    else if (!sensOk) rejectPump("%s", sensTxt);
    else if (cmdReq == 3) { setPumpState(ST_RUN, "lenh chay lien tuc, duty %d%%", duty); holdRun = true; }
    else setPumpState(ST_RUN, "lenh chay, duty %d%%, toi da %lus", duty, runLimit);
  }
  cmdReq = 0;

  int want = pst == ST_RUN ? duty : 0;
  if (want > 0 && outDuty <= 0) kickUntil = now + kickMs;
  if (want > 0 && (long)(kickUntil - now) > 0) want = 100;
  if (want != outDuty) { pumpWrite(want); outDuty = want; }
}

// ===== Nút nhấn phần cứng (ISR) =====
volatile uint32_t btnRiseUs = 0, btnAccUs = 0;
volatile bool btnPressedFlag = false;
void IRAM_ATTR onButton() {
  uint32_t now = micros();
  if (digitalRead(PIN_BUTTON)) { btnRiseUs = now; return; }
  if (now - btnRiseUs >= 50000 && now - btnAccUs >= 50000) {
    btnAccUs = now;
    btnPressedFlag = true;
  }
}

// ===== Xử lý lệnh =====
bool parseSigned(const String &v, float lo, float hi, float &out) {
  if (v.length() == 0 || v.length() > 8) return false;
  char *end = nullptr;
  float f = strtof(v.c_str(), &end);
  if (end == v.c_str() || *end != 0 || isnan(f) || isinf(f) || f < lo || f > hi) return false;
  out = f;
  return true;
}

void saveCalibration() {
  prefs.begin("nk", false);
  prefs.putFloat("calT", calT);
  prefs.putFloat("calH", calH);
  prefs.end();
}

bool parseNum(const String &v, long lo, long hi, long &out) {
  if (v.length() == 0 || v.length() > 6) return false;
  for (char c : v) if (!isDigit(c)) return false;
  out = v.toInt();
  return out >= lo && out <= hi;
}

const char *SET_KEYS[] = {
  "auto", "th", "ledR", "ledG", "ledArray", "fanDuty", "pump", "play", "stop",
  "cmd_id", "src", "lease", "lock", "period", "testT", "testFault", "outage"
};
bool isSetKey(const String &k) {
  for (const char *s : SET_KEYS) if (k == s) return true;
  return false;
}

void setFrom(CmdArgs &a) {
  long x;
  if (a.has("auto")) autoMode = a.get("auto").toInt();
  if (a.has("th")) tempThreshold = a.get("th").toFloat();
  if (!autoMode) {
    if (a.has("ledR")) ledR = a.get("ledR").toInt();
    if (a.has("ledG")) ledG = a.get("ledG").toInt();
    if (a.has("fanDuty") && parseNum(a.get("fanDuty"), 0, 100, x)) fanDuty = x;
  } else if (a.has("ledR") || a.has("ledG") || a.has("fanDuty")) {
    rejectCmd("che do tu dong tai node dang quan ly LED/Quat");
  }
  if (a.has("ledArray")) ledArray = constrain(a.get("ledArray").toInt(), 0, 2);
  if (a.has("pump")) cmdReq = a.get("pump").toInt() ? 1 : 2;
  if (a.has("play")) playSong(a.get("play").toInt());
  if (a.has("stop")) stopSong();
  applyOutputs();
  updatePumpFSM();
}

void ctrlFrom(CmdArgs &a, bool skipSet) {
  lastLinkMs = millis();   // có lệnh đến từ MQTT, USB hoặc web: người điều khiển còn ở đó
  String bad;
  bool calChanged = false;
  const float oldCalT = calT, oldCalH = calH;
  for (int i = 0; i < a.count(); i++) {
    String k = a.key(i), v = a.val(i);
    long x;
    float f;
    if (skipSet && isSetKey(k)) continue;
    if (k == "cmd" && v == "start") cmdReq = 1;
    else if (k == "cmd" && v == "start_hold") cmdReq = 3;
    else if (k == "cmd" && v == "stop") cmdReq = 2;
    else if (k == "duty" && parseNum(v, 1, 100, x)) duty = x;
    else if (k == "lim" && parseNum(v, 3, 300, x)) runLimit = x;
    else if (k == "cd" && parseNum(v, 0, 600, x)) cooldown = x;
    else if (k == "calT" && parseSigned(v, -10.0f, 10.0f, f)) { calT = lroundf(f * 10) / 10.0f; calChanged = true; }
    else if (k == "calH" && parseSigned(v, -30.0f, 30.0f, f)) { calH = lroundf(f * 10) / 10.0f; calChanged = true; }
    else if (bad.isEmpty()) bad = k + "=" + v;
  }
  if (calChanged) {
    // Áp ngay vào số đo hiện tại để bản tin đi kèm không lệch với độ lệch mới (2 giây sau cảm biến mới tự đọc lại).
    if (!isnan(temperature)) temperature += calT - oldCalT;
    if (!isnan(humidity)) humidity = constrain(humidity + (calH - oldCalH), 0.0f, 100.0f);
    saveCalibration();
    logEvent('I', "Hieu chinh cam bien: nhiet do %+.1f C, do am %+.1f %%", calT, calH);
    teleNow = true;
  }
  if (bad.length()) {
    bad.replace("\"", "'");   // lý do lỗi được ghép vào JSON của ack/telemetry: không để lọt dấu nháy kép và gạch chéo ngược
    bad.replace("\\", "/");
    if (cmdReq == 1 || cmdReq == 3) cmdReq = 0;
    strlcpy(badCmd, bad.c_str(), sizeof(badCmd));
  }
  updatePumpFSM();
}

// ===== Bộ đệm vòng khi mất mạng & Khử trùng cmd_id =====
struct BufRec { uint32_t seq, ms; int16_t t, h; uint8_t code; };
BufRec ring[BUF_N];
int ringHead = 0, ringLen = 0;
uint32_t bufDropped = 0, bufReplayed = 0;

void bufPush(const BufRec &r) {
  if (ringLen == BUF_N) { ringHead = (ringHead + 1) % BUF_N; ringLen--; bufDropped++; }
  ring[(ringHead + ringLen) % BUF_N] = r;
  ringLen++;
}

struct SeenCmd { char id[41]; char st[10]; };
SeenCmd seen[DEDUP_N];
int seenNext = 0;
const char *seenStatus(const char *id) {
  for (auto &c : seen) if (c.id[0] && !strcmp(c.id, id)) return c.st;
  return nullptr;
}

String telemetryJson(uint32_t seq) {
  char buf[960];
  unsigned long now = millis();
  long coolLeft = (long)(coolUntil - now);
  long leaseLeft = fanAuto && ledG ? (long)(fanLeaseUntil - now) / 1000 : 0;
  snprintf(buf, sizeof(buf),
    "{\"dev\":\"%s\",\"boot\":%u,\"seq\":%lu,\"up_ms\":%lu,\"valid\":%s,"
    "\"t\":%s,\"h\":%s,\"code\":%d,\"src\":\"%s\",\"ledR\":%d,\"ledG\":%d,\"ledArray\":%d,\"fanDuty\":%d,"
    "\"auto\":%d,\"th\":%.1f,\"song\":%d,\"rain\":%s,\"pump\":{\"st\":\"%s\",\"duty\":%d,\"out\":%d,\"lim\":%lu,\"cd\":%lu,\"el\":%lu,\"hold\":%d,"
    "\"cool\":%ld,\"msg\":\"%s\"},\"lock\":%d,\"fan\":{\"by\":\"%s\",\"lease\":%ld},"
    "\"buf\":{\"n\":%d,\"max\":%d,\"drop\":%lu,\"replay\":%lu},\"period\":%lu,\"rssi\":%d,\"up\":%lu,\"rx\":%lu,\"cal\":{\"t\":%.1f,\"h\":%.1f}}",
    MQTT_DEVICE, bootNo, seq, now, (sensCode == E_OK && !isnan(temperature)) ? "true" : "false",
    isnan(temperature) ? "null" : String(temperature, 1).c_str(),
    isnan(humidity) ? "null" : String(humidity, 0).c_str(),
    sensCode, !isnan(testTemp) ? "test" : simFault ? "sim_fault" : "sensor",
    ledR, ledG, ledArray, fanDuty, autoMode, tempThreshold, songId,
    rain10 == 0x7FFF ? "null" : String(rain10 / 10.0, 0).c_str(),
    ST_NAME[pst], duty, outDuty, runLimit, cooldown, pst == ST_RUN ? (now - stSince) / 1000 : 0UL, holdRun ? 1 : 0,
    coolLeft > 0 ? (coolLeft + 999) / 1000 : 0L, stMsg, safeLock,
    fanAuto ? "auto" : "manual", leaseLeft > 0 ? leaseLeft : 0L,
    ringLen, BUF_N, bufDropped, bufReplayed, telePeriod / 1000, WiFi.RSSI(), now / 1000, mqttRx, calT, calH);
  return buf;
}

void updateFanSafety() {
  if (!fanAuto || !ledG) return;
  const char *why = nullptr;
  if (safeLock) why = "khoa an toan";
  else if (sensCode != E_OK) why = ERR_TXT[sensCode];
  else if (pst == ST_FAULT) why = "may bom dang LOI";
  else if ((long)(millis() - fanLeaseUntil) >= 0) why = "het han lease lenh tu dong";
  if (!why) return;
  ledG = false; fanDuty = 0; fanAuto = false;
  applyOutputs();
  logEvent('W', "Node tat quat/LED xanh: %s", why);
  teleNow = true;
}

void sendAck(const char *id, const char *st, const char *reason) {
  if (!id[0]) return;
  char buf[280];
  snprintf(buf, sizeof(buf),
    "{\"cmd_id\":\"%s\",\"status\":\"%s\",\"reason\":\"%s\",\"boot\":%u,\"up_ms\":%lu,"
    "\"state\":{\"ledR\":%d,\"ledG\":%d,\"ledArray\":%d,\"fanDuty\":%d,\"pump\":\"%s\",\"lock\":%d}}",
    id, st, reason, bootNo, millis(), ledR, ledG, ledArray, fanDuty, ST_NAME[pst], safeLock);
  Serial.printf("@ACK %s\n", buf);
  if (mqtt.connected()) mqtt.publish((TOPIC + "/ack").c_str(), buf);
}

void processJsonCommand(const byte *payload, unsigned int len) {
  mqttRx++;
  JsonDocument doc;
  JsonArgs a;
  char id[41] = "";
  bool isAuto = false;
  if (deserializeJson(doc, payload, len) || !doc.is<JsonObject>()) {
    a.k.push_back("json"); a.v.push_back("invalid");
  } else {
    for (JsonPair p : doc.as<JsonObject>()) {
      String v;
      if (p.value().is<const char *>()) v = p.value().as<const char *>();
      else serializeJson(p.value(), v);
      if (v == "true") v = "1";
      if (v == "false") v = "0";
      if (!strcmp(p.key().c_str(), "cmd_id")) { strlcpy(id, v.c_str(), sizeof(id)); continue; }
      if (!strcmp(p.key().c_str(), "src")) { isAuto = v == "auto"; continue; }
      if (!strcmp(p.key().c_str(), "ping")) { teleNow = true; return; }
      a.k.push_back(p.key().c_str()); a.v.push_back(v);
    }
  }
  if (id[0]) {
    const char *prev = seenStatus(id);
    if (prev) { sendAck(id, "duplicate", prev); return; }
  }
  lastRej[0] = 0;
  if (isAuto && safeLock) rejectCmd("dang khoa an toan");
  else if (isAuto && sensCode != E_OK) rejectCmd("loi cam bien");
  else if (isAuto && pst == ST_FAULT) rejectCmd("may bom dang LOI");
  else if (isAuto && autoMode) rejectCmd("xung dot auto tai node");
  else {
    setFrom(a);
    if (!lastRej[0]) {
      if (a.has("lock")) {
        safeLock = a.get("lock").toInt();
        if (safeLock) { cmdReq = 2; updateFanSafety(); updatePumpFSM(); }
        logEvent(safeLock ? 'W' : 'I', "%s khoa an toan", safeLock ? "Bat" : "Mo");
      }
      long x;
      if (a.has("period") && parseNum(a.get("period"), 1, 60, x)) telePeriod = x * 1000;
      if (a.has("testT")) { String tv = a.get("testT"); testTemp = (tv == "null" || tv == "") ? NAN : tv.toFloat(); }
      if (a.has("testFault")) simFault = a.get("testFault").toInt();
      if (a.has("ledG") && !autoMode) {
        fanAuto = isAuto && ledG;
        long lease = FAN_LEASE_S;
        if (isAuto && a.has("lease")) parseNum(a.get("lease"), 10, 600, lease);
        if (fanAuto) fanLeaseUntil = millis() + lease * 1000UL;
      }
      ctrlFrom(a, true);
    }
  }
  const char *st = lastRej[0] ? "rejected" : "applied";
  if (id[0]) {
    strlcpy(seen[seenNext].id, id, sizeof(seen[0].id));
    strlcpy(seen[seenNext].st, st, sizeof(seen[0].st));
    seenNext = (seenNext + 1) % DEDUP_N;
    sendAck(id, st, lastRej);
  }
  teleNow = true;
}

void onMqtt(char *topic, byte *payload, unsigned int len) {
  processJsonCommand(payload, len);
}

void updateSerialCmd() {
  static char line[512];
  static size_t pos = 0;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      line[pos] = 0;
      if (pos > 0 && line[0] == '{') {
        processJsonCommand((const byte *)line, pos);
      }
      pos = 0;
    } else if (pos + 1 < sizeof(line)) {
      line[pos++] = c;
    } else {
      pos = 0; // tràn dòng thì bỏ qua
    }
  }
}

void updateTelemetryAndMqtt() {
  static unsigned long lastTry = 0, lastTele = 0;
  unsigned long now = millis();
  bool due = teleNow || now - lastTele >= telePeriod;
  bool up = WiFi.status() == WL_CONNECTED && mqtt.connected();
  if (up) lastLinkMs = now;
  if (due) {
    teleNow = false; lastTele = now;
    uint32_t s = ++seqNo;
    String tj = telemetryJson(s);
    Serial.printf("@TELE %s\n", tj.c_str());
    if (!(up && mqtt.publish((TOPIC + "/telemetry").c_str(), tj.c_str()))) {
      bufPush({s, now, (int16_t)(isnan(temperature) ? 0x7FFF : lroundf(temperature * 10)),
               (int16_t)(isnan(humidity) ? 0x7FFF : lroundf(humidity * 10)), (uint8_t)sensCode});
    }
  }
  if (WiFi.status() != WL_CONNECTED) return;
  if (!mqtt.connected()) {
    if (lastTry && now - lastTry < MQTT_RETRY_MS) return;
    lastTry = now;
    WiFiClient probe;
    if (!probe.connect(MQTT_HOST, MQTT_PORT, 350)) return;
    probe.stop();
    String id = String("nhakinh-") + MQTT_DEVICE;
    if (mqtt.connect(id.c_str(), MQTT_USER, MQTT_PASS, (TOPIC + "/status").c_str(), 1, true, "offline")) {
      mqtt.publish((TOPIC + "/status").c_str(), "online", true);
      mqtt.subscribe((TOPIC + "/cmd").c_str(), 1);
      teleNow = true;
    }
    return;
  }
  mqtt.loop();
  for (int i = 0; i < 5 && ringLen; i++) {
    BufRec &r = ring[ringHead];
    char buf[200];
    snprintf(buf, sizeof(buf),
      "{\"dev\":\"%s\",\"boot\":%u,\"seq\":%lu,\"up_ms\":%lu,\"t\":%s,\"h\":%s,\"code\":%u,\"replay\":1}",
      MQTT_DEVICE, bootNo, r.seq, r.ms,
      r.t == 0x7FFF ? "null" : String(r.t / 10.0, 1).c_str(),
      r.h == 0x7FFF ? "null" : String(r.h / 10.0, 0).c_str(), r.code);
    if (!mqtt.publish((TOPIC + "/telemetry").c_str(), buf)) break;
    ringHead = (ringHead + 1) % BUF_N; ringLen--; bufReplayed++;
  }
}

void updateLcd() {
  static unsigned long last = 0;
  static char shown0[17] = "", shown1[17] = "";
  if (!lcd::addr || millis() - last < 1000) return;
  last = millis();
  // Dòng 1: nhiệt độ + độ ẩm. Dòng 2: tình trạng mưa (YL-83 qua Uno) + trạng thái bơm.
  char s0[17], s1[17];
  if (isnan(temperature)) snprintf(s0, sizeof(s0), "Cam bien: E%d", sensCode);
  else if (isnan(humidity)) snprintf(s0, sizeof(s0), "T:%.1fC H:--", temperature);
  else snprintf(s0, sizeof(s0), "T:%.1fC H:%.0f%%", temperature, humidity);
  const char *rainTxt = rain10 == 0x7FFF ? "-- " : rain10 >= 300 ? "CO " : "KHO";
  snprintf(s1, sizeof(s1), "Mua:%s Bom:%s", rainTxt, ST_NAME[pst]);
  if (strcmp(s0, shown0)) { lcd::line(0, s0); strcpy(shown0, s0); }
  if (strcmp(s1, shown1)) { lcd::line(1, s1); strcpy(shown1, s1); }
}

String localStateJson() {
  char buf[256];
  snprintf(buf, sizeof(buf),
    "{\"t\":%s,\"h\":%s,\"ledR\":%d,\"ledG\":%d,\"ledArray\":%d,\"fanDuty\":%d,\"fsm\":{\"st\":\"%s\"},\"ip\":\"%s\"}",
    isnan(temperature) ? "null" : String(temperature, 1).c_str(),
    isnan(humidity) ? "null" : String(humidity, 0).c_str(),
    ledR, ledG, ledArray, fanDuty, ST_NAME[pst],
    (WiFi.status() == WL_CONNECTED ? WiFi.localIP() : WiFi.softAPIP()).toString().c_str());
  return buf;
}

void setup() {
  digitalWrite(PIN_PUMP_B, PUMP_ACTIVE_LOW ? HIGH : LOW); // tắt máy bơm ngay từ khi khởi động
  Serial.begin(USB_SERIAL_BAUD);
  for (int p : {PIN_LED_R, PIN_LED_G, PIN_ARRAY_LED3, PIN_ARRAY_LED4, PIN_PUMP_A, PIN_FAN_A, PIN_FAN_B}) {
    pinMode(p, OUTPUT);
    digitalWrite(p, LOW);
  }
  pinMode(PIN_PUMP_B, OUTPUT);
  digitalWrite(PIN_PUMP_B, PUMP_ACTIVE_LOW ? HIGH : LOW);
  pwmInitPin(PIN_BUZZER, CH_BUZZER, 2000, 8);
  pwmInitPin(PIN_FAN_B, CH_FAN, 5000, PUMP_PWM_BITS);
  applyOutputs();

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL, 100000);
  Wire.setTimeOut(50);
  if (lcd::begin()) { lcd::line(0, LCD_WELCOME); lcd::line(1, "Dang khoi dong.."); }

  dht.begin();
  wifiNet.setTimeout(1);

  prefs.begin("nk", false);
  bootNo = prefs.getUShort("boot", 0) + 1;
  prefs.putUShort("boot", bootNo);
  calT = prefs.getFloat("calT", 0);
  calH = prefs.getFloat("calH", 0);
  if (isnan(calT) || fabsf(calT) > 10) calT = 0;
  if (isnan(calH) || fabsf(calH) > 30) calH = 0;
  prefs.end();

  pinMode(PIN_BUTTON, INPUT_PULLUP);
  attachInterrupt(PIN_BUTTON, onButton, CHANGE);

  if (strlen(STA_SSID) > 0 && strcmp(STA_SSID, "TEN_WIFI") != 0) {
    WiFi.mode(WIFI_AP_STA);
    WiFi.begin(STA_SSID, STA_PASS);
  } else {
    WiFi.mode(WIFI_AP);
  }
  WiFi.softAP(AP_SSID, AP_PASS);
  MDNS.begin(MDNS_NAME);

  wifiNet.setCACert(CA_CERT);          // chỉ tin chứng chỉ do CA của nhóm cấp; KHÔNG dùng setInsecure()
  configTime(0, 0, "pool.ntp.org", "time.google.com");  // giờ cho việc kiểm tra hạn chứng chỉ (không chặn vòng lặp)
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMqtt);
  mqtt.setBufferSize(1024);
  mqtt.setKeepAlive(15);

  server.on("/", []() { server.send_P(200, "text/html; charset=utf-8", INDEX_HTML); });
  server.on("/api/state", []() { server.send(200, "application/json", localStateJson()); });
  server.on("/api/set", []() { WebArgs a; setFrom(a); server.send(200, "application/json", localStateJson()); });
  server.on("/api/ctrl", []() { WebArgs a; ctrlFrom(a, false); server.send(200, "application/json", localStateJson()); });
  server.begin();

  playSong(SONG_COUNT - 1);
  logEvent('B', "Khoi dong #%u (Farm House Rev 1.0.1)", bootNo);
}

void loop() {
  server.handleClient();
  updateSerialCmd();
  if (btnPressedFlag) {
    btnPressedFlag = false;
    ledArray = (ledArray + 1) % 3;
    applyOutputs();
    logEvent('I', "Nut nhan doi che do dai LED -> %d", ledArray);
    teleNow = true;
  }
  updateSong();
  updateSensor();
  updatePumpFSM();
  updateFanSafety();
  updateTelemetryAndMqtt();
  updateBlink();
  updateLcd();
}

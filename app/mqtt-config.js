// Chọn cách nối tới broker cho app và trình giả lập.
// Thứ tự ưu tiên: biến môi trường (MQTT_URL/MQTT_USER/MQTT_PASS/MQTT_CA) > cấu hình an toàn do
// mqtt_broker/tools/setup-secure.js tạo (TLS 8883 + tài khoản trong mqtt_broker/accounts.local) > TCP 1883 không bảo mật.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BROKER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mqtt_broker');

export function secureSetupPresent(dir = BROKER_DIR) {
  return ['tls/ca.crt', 'tls/server.crt', 'passwd', 'accounts.local'].every((p) => fs.existsSync(path.join(dir, p)));
}

// role: tên tài khoản MQTT của tiến trình này ('app', 'sim-01', ...). userEnv/passEnv: tên biến ghi đè riêng.
export function resolveMqtt(role, { userEnv = 'MQTT_USER', passEnv = 'MQTT_PASS', dir = BROKER_DIR } = {}) {
  let url = process.env.MQTT_URL;
  let username = process.env[userEnv];
  let password = process.env[passEnv];
  let caFile = process.env.MQTT_CA || path.join(dir, 'tls', 'ca.crt');

  if (!url && secureSetupPresent(dir)) {
    url = `mqtts://127.0.0.1:${process.env.MQTT_TLS_PORT || 8883}`;
    if (!username) {
      try {
        const accounts = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.local'), 'utf8'));
        if (accounts[role]) { username = role; password = accounts[role]; }
      } catch { /* để trống: broker sẽ từ chối và log nói rõ */ }
    }
  }
  url ||= 'mqtt://127.0.0.1:1883';

  const tls = url.startsWith('mqtts:') && fs.existsSync(caFile)
    ? { ca: fs.readFileSync(caFile), rejectUnauthorized: true }
    : {};
  return { url, username, password, tls, secure: url.startsWith('mqtts:') };
}

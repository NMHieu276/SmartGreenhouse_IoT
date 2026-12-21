// Khởi chạy toàn bộ hệ thống (MQTT Broker + Web App + ESP32 Simulator) bằng 1 lệnh duy nhất.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_DIR = path.join(APP_DIR, '..');
// Có chứng chỉ máy chủ (đã chạy setup-secure.js) thì mở thêm HTTPS cổng 3443 cho điện thoại; HTTPS_PORT=-1 để tắt.
const HAS_CERT = fs.existsSync(path.join(ROOT_DIR, 'mqtt_broker', 'tls', 'server.crt')) && fs.existsSync(path.join(ROOT_DIR, 'mqtt_broker', 'tls', 'server.key'));
const EXTRA_ENV = HAS_CERT && process.env.HTTPS_PORT === undefined ? { HTTPS_PORT: '3443' } : {};

function run(name, script, cwd, delayMs = 0) {
  setTimeout(() => {
    const child = spawn(process.execPath, [script], {
      cwd,
      stdio: 'inherit',
      env: { ...process.env, ...EXTRA_ENV, SHOW_TEST_PASSWORDS: process.env.SHOW_TEST_PASSWORDS ?? '1' },
    });
    child.on('exit', (code) => {
      if (code !== null && code !== 0) console.error(`[${name}] exited with code ${code}`);
    });
    children.push(child);
  }, delayMs);
}

const children = [];
process.on('SIGINT', () => {
  for (const c of children) c.kill('SIGTERM');
  process.exit(0);
});
process.on('SIGTERM', () => {
  for (const c of children) c.kill('SIGTERM');
  process.exit(0);
});

console.log('Dang khoi dong SmartGreenhouse_IoT (Broker + App + ESP32 Simulator)...');
run('BROKER', path.join(ROOT_DIR, 'mqtt_broker', 'broker.js'), ROOT_DIR, 0);
run('SERVER', path.join(APP_DIR, 'server.js'), APP_DIR, 500);
run('SIM', path.join(APP_DIR, 'tools', 'sim_esp32.js'), APP_DIR, 1100);

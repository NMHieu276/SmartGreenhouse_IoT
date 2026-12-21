// Độ bền của máy chủ trước dữ liệu và yêu cầu bất thường: không được sập tiến trình.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { startBroker } from '../../mqtt_broker/broker.js';
import { connectMqtt } from '../mqtt-client.js';
import { hashPassword, parseCookies } from '../auth.js';

const APP = fileURLToPath(new URL('..', import.meta.url));

async function waitFor(fn, label, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting for ' + label);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Gửi yêu cầu thô để đặt được tiêu đề Cookie sai định dạng (fetch không cho phép).
function rawGet(port, pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

test('Cookie sai định dạng không làm hỏng việc đọc phiên', () => {
  assert.deepEqual(parseCookies('sid=%'), { sid: '%' });
  assert.deepEqual(parseCookies('a=1; sid=%E0%A4%A; b=2'), { a: '1', sid: '%E0%A4%A', b: '2' });
  assert.deepEqual(parseCookies('sid=abc%20def'), { sid: 'abc def' });
});

test('Máy chủ vẫn chạy sau cookie hỏng và bản tin JSON bất thường từ thiết bị', { timeout: 25000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-robust-'));
  const usersFile = path.join(dir, 'users.json');
  fs.writeFileSync(usersFile, JSON.stringify({ xem: { role: 'viewer', hash: hashPassword('p2') } }));
  const broker = await startBroker({ port: 0, host: '127.0.0.1', quiet: true });
  const mqttUrl = `mqtt://127.0.0.1:${broker.port}`;
  const base = 'nhakinh';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: APP,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MQTT_URL: mqttUrl, MQTT_BASE: base, DATA_DIR: dir, PORT: '0', HTTPS_PORT: '-1', USERS_FILE: usersFile },
  });
  let output = '';
  child.stdout.on('data', (b) => { output += b; });
  child.stderr.on('data', (b) => { output += b; });
  const dev = connectMqtt(mqttUrl, { clientId: 'test-robust-dev' });
  dev.on('error', () => {});
  try {
    const port = Number((await waitFor(() => output.match(/localhost:(\d+)/), 'http port: ' + output))[1]);
    await waitFor(() => output.includes('MQTT: da ket noi'), 'server mqtt');
    await waitFor(() => dev.connected, 'dev mqtt');

    // 1) Cookie hỏng: phải trả 401, không sập
    assert.equal(await rawGet(port, '/api/devices', { Cookie: 'sid=%' }), 401);

    // 2) Bản tin JSON hợp lệ nhưng không phải đối tượng (null, số, chuỗi, mảng) trên mọi chủ đề
    for (const kind of ['telemetry', 'event', 'ack']) {
      for (const payload of ['null', '42', '"x"', '[1,2]', 'true']) {
        dev.publish(`${base}/esp32-01/${kind}`, payload, { qos: 1 });
      }
    }
    // 3) Một bản tin tốt phía sau để chắc chắn các bản xấu đã được xử lý xong
    dev.publish(`${base}/esp32-01/telemetry`, JSON.stringify({ boot: 1, seq: 1, t: 25.5, h: 60, code: 0, valid: true }), { qos: 1 });
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', body: JSON.stringify({ user: 'xem', pass: 'p2' }) });
      const cookie = res.headers.get('set-cookie')?.split(';')[0];
      const snap = await (await fetch(`http://127.0.0.1:${port}/api/devices`, { headers: { Cookie: cookie } })).json();
      return snap.devices['esp32-01']?.tele?.t === 25.5;
    }, 'telemetry tốt sau các bản xấu: ' + output);

    assert.equal(child.exitCode, null, 'tiến trình máy chủ phải còn chạy:\n' + output);
  } finally {
    dev.end(true);
    const stopped = child.exitCode === null ? once(child, 'close') : Promise.resolve();
    child.kill('SIGTERM');
    await stopped;
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

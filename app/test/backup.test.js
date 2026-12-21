// Kiểm thử sao lưu SQLite (T10): bản sao giống gốc, vẫn đúng khi gốc nhận thêm dữ liệu sau đó, từ chối ghi đè.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupDb, verifyBackup, snapshotStats } from '../backup.js';
import { openMessageStore } from '../mqtt-store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ghs-backup-'));

test('Sao lưu SQLite: bản sao cùng số dòng và băm, gốc ghi thêm vẫn so được tới cùng id', () => {
  const dir = tmp();
  const src = path.join(dir, 'mqtt.sqlite');
  const store = openMessageStore(src);
  for (let i = 1; i <= 20; i++) store.append('vju/nhakinh/esp32-01/telemetry', JSON.stringify({ boot: 1, seq: i, t: 24 + i / 10 }));
  const out = path.join(dir, 'bk', 'b.sqlite');
  const r = backupDb(src, out);
  assert.ok(r.bytes > 0 && /^[0-9a-f]{64}$/.test(r.sha256));
  assert.equal(snapshotStats(out).counts.mqtt_messages, 20);
  assert.equal(verifyBackup(out, src).ok, true);
  // gốc tiếp tục nhận dữ liệu sau khi sao lưu: bản sao vẫn khớp phần tới id đã sao lưu
  for (let i = 21; i <= 25; i++) store.append('vju/nhakinh/esp32-01/telemetry', JSON.stringify({ boot: 1, seq: i }));
  const v = verifyBackup(out, src);
  assert.equal(v.ok, true);
  assert.equal(v.backup.counts.mqtt_messages, 20);
  assert.equal(snapshotStats(src).counts.mqtt_messages, 25);
  store.close?.();
});

test('Sao lưu SQLite: phát hiện bản sao bị sửa và không ghi đè tệp đã có', () => {
  const dir = tmp();
  const src = path.join(dir, 'mqtt.sqlite');
  const store = openMessageStore(src);
  for (let i = 1; i <= 5; i++) store.append('vju/nhakinh/esp32-01/telemetry', `{"seq":${i}}`);
  const out = path.join(dir, 'b.sqlite');
  backupDb(src, out);
  assert.throws(() => backupDb(src, out), /da ton tai/);
  const bk = new DatabaseSync(out);
  bk.exec("UPDATE mqtt_messages SET payload = X'7B7D' WHERE id = 3");
  bk.close();
  assert.equal(verifyBackup(out, src).ok, false);
  store.close?.();
});

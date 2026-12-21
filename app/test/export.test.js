// Kiểm thử xuất dữ liệu: khoảng ngày, CSV, đếm mất/trùng theo boot, bản gửi bù, lệnh và độ trễ.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openMessageStore } from '../mqtt-store.js';
import { openAppDb } from '../app-db.js';
import { buildExport, bootReport, dayRange, openExporter, toCsv, COLUMNS } from '../export.js';

test('Xuất dữ liệu: khoảng ngày hợp lệ, từ chối ngày sai, ngược, quá dài', () => {
  const r = dayRange('2026-12-19', '2026-12-19');
  assert.equal(new Date(r.toIso) - new Date(r.fromIso), 24 * 3600 * 1000 - (new Date(r.fromIso).getTimezoneOffset() - new Date(r.toIso).getTimezoneOffset()) * 60000);
  assert.ok(new Date(dayRange('2026-12-18', '2026-12-19').toIso) - new Date(dayRange('2026-12-18', '2026-12-19').fromIso) > 24 * 3600 * 1000);
  for (const [a, b] of [['2026-13-01', '2026-13-01'], ['2026-02-30', '2026-02-30'], ['2026-12-20', '2026-12-19'], ['abc', '2026-12-19'], ['2025-01-01', '2026-12-19']]) {
    assert.throws(() => dayRange(a, b), RangeError, `${a}..${b}`);
  }
});

test('Xuất dữ liệu: CSV có BOM, thoát dấu phẩy, nháy kép và xuống dòng', () => {
  const csv = toCsv(['a', 'b'], [{ a: 'x,y', b: 'dòng "1"\nhai' }, { a: null, b: 0 }]);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.equal(csv.slice(1), 'a,b\r\n"x,y","dòng ""1""\nhai"\r\n,0\r\n');
  assert.equal(toCsv(['a'], []).slice(1), 'a\r\n');
});

test('Xuất dữ liệu: đếm mất, trùng và bản gửi bù theo từng lần khởi động', () => {
  const row = (boot, seq, sec, replay = 0) => ({ boot, seq, replay, time_utc: new Date(Date.UTC(2026, 11, 19, 3, 0, sec)).toISOString() });
  const rep = bootReport([row(7, 1, 0), row(7, 2, 5), row(7, 4, 15), row(7, 4, 16), row(8, 56, 100, 1), row(8, 57, 105, 1), row(8, 58, 110)]);
  assert.deepEqual(rep.map((r) => [r.boot, r.rows, r.first_seq, r.last_seq, r.missing, r.duplicates, r.replayed, r.span_s]), [
    [7, 4, 1, 4, 1, 1, 0, 16],
    [8, 3, 56, 58, 0, 0, 2, 10],
  ]);
});

test('Xuất dữ liệu: từ SQLite ra telemetry, lệnh, sự kiện và tóm tắt đúng số liệu', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghs-export-'));
  const file = path.join(dir, 'mqtt.sqlite');
  try {
    const store = openMessageStore(file);
    const db = openAppDb(file);
    const day = (h, m, s) => new Date(2026, 11, 19, h, m, s).getTime();
    const tele = (ts, o) => store.append('vju/nhakinh/esp32-01/telemetry', JSON.stringify(o), {}, ts);
    tele(day(10, 0, 0), { dev: 'esp32-01', boot: 9, seq: 1, up_ms: 1000, valid: true, t: 24.5, h: 60, code: 0, rain: null, rssi: -60, pump: { st: 'DUNG', duty: 80, out: 0, hold: 0 }, buf: { n: 0, max: 30, drop: 0, replay: 0 } });
    tele(day(10, 0, 5), { dev: 'esp32-01', boot: 9, seq: 2, t: 24.7, h: 61, cal: { t: -0.8, h: -6 }, code: 0, rain: 40, rssi: -64, pump: { st: 'CHAY', duty: 80, out: 80, hold: 1 } });
    tele(day(10, 0, 20), { dev: 'esp32-01', boot: 9, seq: 4, replay: 1, t: 25, h: 62, code: 0 });
    tele(day(10, 0, 25), { dev: 'esp32-01', boot: 9, seq: 5, t: null, h: null, code: 2, rssi: -70 });
    store.append('vju/nhakinh/sim-01/telemetry', JSON.stringify({ boot: 1, seq: 1, t: 99, h: 1, code: 0 }), {}, day(10, 0, 1)); // thiết bị khác
    tele(new Date(2026, 11, 20, 0, 0, 1).getTime(), { boot: 9, seq: 6, t: 30, h: 70, code: 0 }); // ngoài khoảng
    store.append('vju/nhakinh/esp32-01/event', JSON.stringify({ lv: 'warn', boot: 9, ms: 5000, msg: 'DHT loi, "thu lai"' }), {}, day(10, 0, 26));
    store.append('vju/nhakinh/esp32-01/status', 'online', {}, day(10, 0, 0));

    for (const [i, ms] of [150, 300, 450].entries()) {
      const id = `esp32-01-t${i}`;
      db.insertCommand({ cmd_id: id, dev: 'esp32-01', user: 'van-hanh', role: 'operator', src: 'web', payload: '{"ledR":1}', created_at: day(10, 1, i) });
      db.setCommandStatus({ cmd_id: id, status: 'applied', ack_at: new Date(day(10, 1, i) + ms).toISOString(), latency_ms: ms });
    }
    db.insertCommand({ cmd_id: 'esp32-01-x', dev: 'esp32-01', user: 'van-hanh', role: 'operator', src: 'web', payload: '{}', created_at: day(10, 2, 0) });
    db.setCommandStatus({ cmd_id: 'esp32-01-x', status: 'timeout', reason: 'khong nhan ack' });
    store.close(); db.close();

    const ex = openExporter(file);
    try {
      const q = { dev: 'esp32-01', from: '2026-12-19', to: '2026-12-19' };
      const t = buildExport(ex, { ...q, kind: 'telemetry' });
      assert.match(t.filename, /^esp32-01-telemetry-2026-12-19_2026-12-19\.csv$/);
      const lines = t.body.replace(/^\ufeff/, '').trim().split('\r\n');
      assert.equal(lines[0], COLUMNS.telemetry.join(','));
      assert.equal(lines.length, 5, '4 bản của esp32-01 trong ngày, không lẫn thiết bị khác hay ngày khác');
      const head = COLUMNS.telemetry;
      const cols = (l) => Object.fromEntries(l.split(',').map((v, i) => [head[i], v]));
      assert.equal(cols(lines[2]).rain, '40');
      assert.equal(cols(lines[2]).pump_hold, '1');
      assert.deepEqual([cols(lines[2]).t_raw, cols(lines[2]).h_raw, cols(lines[2]).cal_t, cols(lines[2]).cal_h], ['25.5', '67', '-0.8', '-6'], 'số thô = số hiển thị trừ độ lệch bù');
      assert.deepEqual([cols(lines[1]).t_raw, cols(lines[1]).cal_t], ['24.5', ''], 'firmware cũ không có cal: thô = hiển thị');
      assert.equal(cols(lines[3]).replay, '1');
      assert.equal(cols(lines[4]).t, '');

      const s = JSON.parse(buildExport(ex, { ...q, kind: 'summary', format: 'json' }).body);
      assert.equal(s.telemetry.rows, 4);
      assert.equal(s.telemetry.live, 3);
      assert.equal(s.telemetry.replayed, 1);
      assert.deepEqual(s.telemetry.t, { n: 2, min: 24.5, avg: 24.6, median: 24.6, p95: 24.7, max: 24.7 });
      assert.deepEqual(s.telemetry.by_code, { 0: 2, 2: 1 });
      assert.equal(s.telemetry.boots[0].missing, 1, 'seq 3 bị mất giữa 2 và 4');
      assert.equal(s.commands.rows, 4);
      assert.deepEqual(s.commands.by_status, { applied: 3, timeout: 1 });
      assert.deepEqual(s.commands.latency_ms_applied, { n: 3, min: 150, avg: 300, median: 300, p95: 450, max: 450 });
      assert.equal(s.events.by_level.warn, 1);

      const c = buildExport(ex, { ...q, kind: 'commands' }).body.replace(/^\ufeff/, '').trim().split('\r\n');
      assert.equal(c.length, 5);
      const ev = buildExport(ex, { ...q, kind: 'events' }).body;
      assert.ok(ev.includes('"DHT loi, ""thu lai"""'));
      const j = JSON.parse(buildExport(ex, { ...q, kind: 'status', format: 'json' }).body);
      assert.deepEqual([j.count, j.rows[0].status], [1, 'online']);

      assert.throws(() => buildExport(ex, { ...q, kind: 'audit' }), RangeError);
      assert.throws(() => buildExport(ex, { ...q, dev: '../x', kind: 'telemetry' }), RangeError);
      assert.throws(() => buildExport(ex, { ...q, kind: 'telemetry', format: 'xml' }), RangeError);
    } finally { ex.close(); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

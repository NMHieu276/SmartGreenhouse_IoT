// Xuất dữ liệu đo ra tệp (CSV hoặc JSON) từ SQLite, theo thiết bị và khoảng ngày.
// Nguồn là bảng mqtt_messages (lưu nguyên bản tin, kể cả bản ghi gửi bù) và bảng commands (lệnh + ack + độ trễ),
// nên đầy đủ hơn CSV theo ngày (CSV theo ngày không có boot/seq/rain/bản gửi bù).
// Dùng chung cho API /api/export (web, điện thoại) và tools/export.js (dòng lệnh, lấy minh chứng cho báo cáo).
import { DatabaseSync } from 'node:sqlite';

export const KINDS = ['telemetry', 'events', 'status', 'commands', 'summary'];
export const FORMATS = ['csv', 'json'];
export const MAX_DAYS = 366;
export const validDevName = (n) => typeof n === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(n);

const pad = (n) => String(n).padStart(2, '0');
export const localTime = (ts) => {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
export const todayLocal = () => localTime(Date.now()).slice(0, 10);

// "YYYY-MM-DD" (giờ máy chủ) -> mốc ISO. Khoảng là [từ 00:00 ngày from, đến 00:00 ngày sau ngày to).
export function dayRange(from, to) {
  const re = /^(\d{4})-(\d{2})-(\d{2})$/;
  const a = re.exec(from ?? ''), b = re.exec(to ?? '');
  if (!a || !b) throw new RangeError('ngay phai co dang YYYY-MM-DD');
  const exists = (m) => { const d = new Date(+m[1], +m[2] - 1, +m[3]); return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3]; };
  if (!exists(a) || !exists(b)) throw new RangeError('ngay khong ton tai');
  const start = new Date(+a[1], +a[2] - 1, +a[3]);
  const end = new Date(+b[1], +b[2] - 1, +b[3] + 1);
  if (end <= start) throw new RangeError('ngay den phai sau hoac bang ngay tu');
  if ((end - start) / 86400000 > MAX_DAYS) throw new RangeError(`khoang toi da ${MAX_DAYS} ngay`);
  return { fromIso: start.toISOString(), toIso: end.toISOString() };
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const parse = (blob) => {
  try { return JSON.parse(Buffer.from(blob).toString('utf8')); } catch { return null; }
};

export const COLUMNS = {
  telemetry: ['time_utc', 'time_local', 'boot', 'seq', 'replay', 't', 'h', 'code', 'valid', 'rain',
    't_raw', 'h_raw', 'cal_t', 'cal_h',
    'ledR', 'ledG', 'ledArray', 'fanDuty', 'auto', 'th', 'lock',
    'pump_st', 'pump_duty', 'pump_out', 'pump_hold', 'pump_lim', 'pump_cd', 'pump_el',
    'buf_n', 'buf_drop', 'buf_replay', 'rssi', 'up_ms', 'period'],
  events: ['time_utc', 'time_local', 'level', 'boot', 'ms', 'msg'],
  status: ['time_utc', 'time_local', 'status'],
  commands: ['cmd_id', 'time_utc', 'time_local', 'user', 'role', 'src', 'payload', 'sent_at', 'sends', 'status', 'reason', 'ack_at', 'latency_ms'],
  boots: ['boot', 'first_time_utc', 'last_time_utc', 'span_s', 'rows', 'replayed', 'first_seq', 'last_seq', 'missing', 'duplicates'],
};

// Số đo thô của cảm biến = số đã hiệu chỉnh trừ độ lệch bù (firmware cũ không có trường cal thì thô = đã hiệu chỉnh).
const raw = (v, off, digits) => (num(v) == null ? null : +(v - (num(off) ?? 0)).toFixed(digits));

function telemetryRow(received_at, d) {
  const p = d.pump || {}, b = d.buf || {};
  return {
    time_utc: received_at, time_local: localTime(received_at),
    boot: num(d.boot), seq: num(d.seq), replay: d.replay ? 1 : 0,
    t: num(d.t), h: num(d.h), code: num(d.code), valid: d.valid == null ? null : (d.valid ? 1 : 0), rain: num(d.rain),
    t_raw: raw(d.t, d.cal?.t, 1), h_raw: raw(d.h, d.cal?.h, 0), cal_t: num(d.cal?.t), cal_h: num(d.cal?.h),
    ledR: num(d.ledR), ledG: num(d.ledG), ledArray: num(d.ledArray), fanDuty: num(d.fanDuty),
    auto: d.auto == null ? null : (d.auto ? 1 : 0), th: num(d.th), lock: d.lock == null ? null : (d.lock ? 1 : 0),
    pump_st: p.st ?? null, pump_duty: num(p.duty), pump_out: num(p.out), pump_hold: num(p.hold), pump_lim: num(p.lim), pump_cd: num(p.cd), pump_el: num(p.el),
    buf_n: num(b.n), buf_drop: num(b.drop), buf_replay: num(b.replay), rssi: num(d.rssi), up_ms: num(d.up_ms), period: num(d.period),
  };
}

const stat = (arr) => {
  const v = arr.filter((x) => typeof x === 'number');
  if (!v.length) return null;
  const s = [...v].sort((x, y) => x - y);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
  const r = (x) => Math.round(x * 100) / 100;
  return { n: v.length, min: s[0], avg: r(v.reduce((a, b) => a + b, 0) / v.length), median: r(s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2), p95: q(0.95), max: s[s.length - 1] };
};

// Đếm mất/trùng theo từng lần khởi động (boot): seq tăng 1 sau mỗi bản tin nên khoảng trống = bản bị mất.
// Chỉ đếm giữa seq nhỏ nhất và lớn nhất có trong khoảng; bản cũ bị vòng đệm đè ở đầu khoảng không tính là "mất" ở đây
// mà nằm ở buf_drop do thiết bị tự báo.
export function bootReport(rows) {
  const byBoot = new Map();
  for (const r of rows) {
    if (r.boot == null || r.seq == null) continue;
    if (!byBoot.has(r.boot)) byBoot.set(r.boot, []);
    byBoot.get(r.boot).push(r);
  }
  return [...byBoot.entries()].sort((a, b) => a[0] - b[0]).map(([boot, list]) => {
    const seqs = list.map((r) => r.seq);
    const uniq = new Set(seqs);
    const first = seqs.reduce((a, b) => Math.min(a, b)), last = seqs.reduce((a, b) => Math.max(a, b));
    let t0 = Infinity, t1 = -Infinity;
    for (const r of list) { const x = Date.parse(r.time_utc); if (x < t0) t0 = x; if (x > t1) t1 = x; }
    return {
      boot, first_time_utc: new Date(t0).toISOString(), last_time_utc: new Date(t1).toISOString(), span_s: Math.round((t1 - t0) / 1000),
      rows: list.length, replayed: list.filter((r) => r.replay).length,
      first_seq: first, last_seq: last, missing: last - first + 1 - uniq.size, duplicates: list.length - uniq.size,
    };
  });
}

export function toCsv(columns, rows) {
  const cell = (v) => {
    if (v == null) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // BOM để Excel đọc đúng tiếng Việt
  return '\ufeff' + columns.join(',') + '\r\n' + rows.map((r) => columns.map((c) => cell(r[c])).join(',')).join('\r\n') + (rows.length ? '\r\n' : '');
}

export function openExporter(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  const msgs = db.prepare('SELECT received_at, payload FROM mqtt_messages WHERE topic GLOB ? AND received_at >= ? AND received_at < ? ORDER BY id');
  const cmds = db.prepare('SELECT * FROM commands WHERE dev = ? AND created_at >= ? AND created_at < ? ORDER BY created_at');

  const messages = (dev, kind, from, to) => msgs.all(`*/${dev}/${kind}`, from, to);
  const api = {
    telemetry(dev, from, to) {
      return messages(dev, 'telemetry', from, to).map((m) => { const d = parse(m.payload); return d && typeof d === 'object' ? telemetryRow(m.received_at, d) : null; }).filter(Boolean);
    },
    events(dev, from, to) {
      return messages(dev, 'event', from, to).map((m) => {
        const d = parse(m.payload) || {};
        return { time_utc: m.received_at, time_local: localTime(m.received_at), level: d.lv ?? null, boot: num(d.boot), ms: num(d.ms), msg: d.msg ?? null };
      });
    },
    status(dev, from, to) {
      return messages(dev, 'status', from, to).map((m) => ({ time_utc: m.received_at, time_local: localTime(m.received_at), status: Buffer.from(m.payload).toString('utf8') }));
    },
    commands(dev, from, to) {
      return cmds.all(dev, from, to).map((c) => ({
        cmd_id: c.cmd_id, time_utc: c.created_at, time_local: localTime(c.created_at), user: c.user, role: c.role, src: c.src, payload: c.payload,
        sent_at: c.sent_at, sends: c.sends, status: c.status, reason: c.reason, ack_at: c.ack_at, latency_ms: c.latency_ms,
      }));
    },
    summary(dev, from, to, label = {}) {
      const tele = api.telemetry(dev, from, to), cm = api.commands(dev, from, to), ev = api.events(dev, from, to), st = api.status(dev, from, to);
      const live = tele.filter((r) => !r.replay);
      const boots = bootReport(tele);
      const count = (arr, f) => arr.reduce((o, x) => { const k = f(x) ?? 'null'; o[k] = (o[k] || 0) + 1; return o; }, {});
      const applied = cm.filter((c) => c.status === 'applied' && typeof c.latency_ms === 'number');
      return {
        dev, ...label, generated_at: new Date().toISOString(), timezone_note: 'time_utc la UTC; time_local la gio may chu',
        telemetry: {
          rows: tele.length, live: live.length, replayed: tele.length - live.length,
          first_utc: tele[0]?.time_utc ?? null, last_utc: tele.at(-1)?.time_utc ?? null,
          t: stat(live.filter((r) => r.code === 0).map((r) => r.t)), h: stat(live.filter((r) => r.code === 0).map((r) => r.h)),
          rain: stat(live.map((r) => r.rain)), rssi: stat(live.map((r) => r.rssi)),
          by_code: count(live, (r) => r.code), by_pump_state: count(live, (r) => r.pump_st),
          boots, missing_total: boots.reduce((a, b) => a + b.missing, 0), duplicates_total: boots.reduce((a, b) => a + b.duplicates, 0),
          buf_drop_max: tele.reduce((a, r) => Math.max(a, r.buf_drop ?? 0), 0),
        },
        commands: { rows: cm.length, by_status: count(cm, (c) => c.status), latency_ms_applied: stat(applied.map((c) => c.latency_ms)), by_user: count(cm, (c) => c.user) },
        events: { rows: ev.length, by_level: count(ev, (e) => e.level) },
        status_changes: { rows: st.length, by_status: count(st, (s) => s.status) },
      };
    },
    close() { db.close(); },
  };
  return api;
}

// Tạo nội dung xuất: trả { filename, type, body } (body là chuỗi).
export function buildExport(exporter, { dev, kind, from, to, format = 'csv' }) {
  if (!validDevName(dev)) throw new RangeError('ten thiet bi khong hop le');
  if (!KINDS.includes(kind)) throw new RangeError(`kind phai la mot trong: ${KINDS.join(', ')}`);
  if (!FORMATS.includes(format)) throw new RangeError('format phai la csv hoac json');
  const { fromIso, toIso } = dayRange(from, to);
  const name = `${dev}-${kind}-${from}_${to}`;
  if (kind === 'summary') {
    const s = exporter.summary(dev, fromIso, toIso, { from, to });
    return format === 'json'
      ? { filename: `${name}.json`, type: 'application/json; charset=utf-8', body: JSON.stringify(s, null, 2) + '\n' }
      : { filename: `${name}.csv`, type: 'text/csv; charset=utf-8', body: toCsv(COLUMNS.boots, s.telemetry.boots) };
  }
  const rows = exporter[kind](dev, fromIso, toIso);
  return format === 'json'
    ? { filename: `${name}.json`, type: 'application/json; charset=utf-8', body: JSON.stringify({ dev, kind, from, to, count: rows.length, rows }, null, 2) + '\n' }
    : { filename: `${name}.csv`, type: 'text/csv; charset=utf-8', body: toCsv(COLUMNS[kind], rows) };
}

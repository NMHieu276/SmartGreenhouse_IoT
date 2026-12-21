// Bộ đo trên nhà kính THẬT qua Web API của máy chủ đang chạy (cổng 3000). Mỗi pha ghi kết quả ra demo_log/field-<pha>.json.
//   node tools/field-test.js t4 t5 t3 ...        (không đối số = các pha tự động theo thứ tự mặc định)
// Đọc mật khẩu 3 tài khoản từ app/data/accounts-app.local (không in ra). Thiết bị mặc định esp32-01.
// Pha tác động phần cứng thật: t3, t11 (bơm), t2 (bơm + lỗi mô phỏng), t6 (quạt, đèn xanh), t4 (LED đỏ).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(APP, '..', 'demo_log');
const BASE = process.env.APP_URL || 'http://127.0.0.1:3000';
const DEV = process.env.DEV || 'esp32-01';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pw = Object.fromEntries(fs.readFileSync(path.join(APP, 'data', 'accounts-app.local'), 'utf8').trim().split('\n').map((l) => l.split(' ')).map(([u, , p]) => [u, p]));
fs.mkdirSync(OUT, { recursive: true });

async function login(user) {
  const r = await fetch(BASE + '/api/login', { method: 'POST', body: JSON.stringify({ user, pass: pw[user] }) });
  if (!r.ok) throw new Error(`dang nhap ${user} that bai: ${r.status}`);
  return r.headers.get('set-cookie').split(';')[0];
}
const call = async (ck, p, body) => {
  const r = await fetch(BASE + p, { method: body === undefined ? 'GET' : 'POST', headers: { Cookie: ck || '' }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
};
const tele = async (ck) => (await call(ck, '/api/devices')).body.devices[DEV]?.tele;
const cmdRow = async (ck, id) => (await call(ck, `/api/commands/${DEV}`)).body.commands.find((c) => c.cmd_id === id);
async function waitCmd(ck, id, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const c = await cmdRow(ck, id);
    if (c && c.status !== 'pending') return c;
    if (Date.now() > end) return c;
    await sleep(150);
  }
}
async function send(ck, cmd, waitMs = 8000) {
  const r = await call(ck, `/api/cmd/${DEV}`, cmd);
  if (r.status !== 202) return { http: r.status, err: r.body?.err };
  const c = await waitCmd(ck, r.body.cmd.cmd_id, waitMs);
  return { http: 202, cmd_id: c.cmd_id, status: c.status, reason: c.reason, latency_ms: c.latency_ms, ack_payload: c.ack_payload };
}
async function until(fn, ms, step = 400) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); }
}
const db = () => new DatabaseSync(path.join(APP, 'data', 'mqtt.sqlite'), { readOnly: true });
function events(sinceIso) {
  const d = db();
  try {
    return d.prepare("SELECT received_at, payload FROM mqtt_messages WHERE topic = ? AND received_at >= ? ORDER BY id").all(`vju/nhakinh/${DEV}/event`, sinceIso)
      .map((r) => ({ at: r.received_at, ...JSON.parse(Buffer.from(r.payload).toString()) }));
  } finally { d.close(); }
}
const save = (name, obj) => { fs.writeFileSync(path.join(OUT, `field-${name}.json`), JSON.stringify(obj, null, 2)); console.log(`== ${name}:`, JSON.stringify(obj).slice(0, 900)); };
const pumpIdle = async (ck) => { // đảm bảo bơm dừng và hết nghỉ bảo vệ
  await send(ck, { cmd: 'stop' });
  await until(async () => { const t = await tele(ck); return t?.pump?.st === 'DUNG' && (t.pump.cool || 0) === 0; }, 20000);
};

const PHASES = {
  async t4() { // độ trễ lệnh -> ack
    const ck = await login('van-hanh'); const lat = []; const fails = [];
    for (let i = 0; i < 40; i++) {
      const r = await send(ck, { ledR: i % 2 === 0 ? 1 : 0 });
      if (r.status === 'applied') lat.push(r.latency_ms); else fails.push(r);
      await sleep(700);
    }
    await send(ck, { ledR: 0 });
    const s = [...lat].sort((a, b) => a - b); const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
    return { n_sent: 40, n_applied: lat.length, fails, min: s[0], median: q(0.5), p95: q(0.95), max: s[s.length - 1], mean: Math.round(lat.reduce((a, b) => a + b, 0) / lat.length), samples: lat };
  },
  async t5() { // lệnh trùng
    const ck = await login('van-hanh');
    const first = await send(ck, { ledArray: 1 });
    const rs = await call(ck, `/api/cmd/${DEV}`, { resend: first.cmd_id });
    await sleep(1500);
    const again = await cmdRow(ck, first.cmd_id);
    const rs2 = await call(ck, `/api/cmd/${DEV}`, { resend: first.cmd_id });
    await sleep(1500);
    const again2 = await cmdRow(ck, first.cmd_id);
    await send(ck, { ledArray: 0 });
    return { first, resend1_http: rs.status, after_resend1: { status: again.status, reason: again.reason, sends: again.sends }, resend2_http: rs2.status, after_resend2: { status: again2.status, reason: again2.reason, sends: again2.sends } };
  },
  async t3() { // bơm chạy định giờ 15 s rồi nghỉ 10 s
    const ck = await login('van-hanh'); const admin = await login('quan-tri');
    await send(admin, { lim: 15, cd: 10, duty: 60 });
    await pumpIdle(ck);
    const since = new Date(Date.now() - 1000).toISOString();
    const t0 = Date.now();
    const start = await send(ck, { cmd: 'start' });
    await sleep(3000);
    const early = await send(ck, { cmd: 'start' }); // đang CHẠY -> từ chối
    const stopped = await until(async () => { const e = events(since).find((x) => /CHAY -> DUNG/.test(x.msg)); return e; }, 25000, 500);
    const wallS = (Date.now() - t0) / 1000;
    const rest = await send(ck, { cmd: 'start' }); // đang nghỉ -> từ chối
    await sleep(11000);
    const tl = await tele(ck);
    const ev = events(since).filter((x) => /FSM/.test(x.msg));
    const run = ev.find((x) => /-> CHAY/.test(x.msg)), stop = ev.find((x) => /CHAY -> DUNG/.test(x.msg));
    return { start, early_during_run: early, rest_during_cooldown: rest, run_ms_device: run && stop ? stop.ms - run.ms : null, wall_s_to_stop_event: wallS, after_wait: { st: tl.pump.st, cool: tl.pump.cool }, fsm_events: ev.map((e) => ({ ms: e.ms, msg: e.msg })) };
  },
  async t11() { // chạy liên tục, chỉnh công suất, dừng; vai vận hành bị 403
    const op = await login('van-hanh'); const admin = await login('quan-tri');
    await pumpIdle(admin);
    await send(admin, { duty: 60 });
    const denied = await call(op, `/api/cmd/${DEV}`, { cmd: 'start_hold' });
    const since = new Date(Date.now() - 1000).toISOString();
    const hold = await send(admin, { cmd: 'start_hold' });
    await sleep(6000);
    const steps = [];
    const sample = async (label) => { const t = await tele(admin); steps.push({ label, st: t.pump.st, hold: t.pump.hold, duty: t.pump.duty, out: t.pump.out, el: t.pump.el }); };
    await sample('sau 6 s');
    for (const d of [30, 100, 5, 60]) { const r = await send(admin, { duty: d }); await sleep(2500); await sample(`duty=${d} (${r.status})`); }
    await sleep(Math.max(0, 22000 - 6000 - 4 * 2500)); // tổng > 15 s
    await sample('sau > 20 s (vượt giới hạn 15 s)');
    const stop = await send(admin, { cmd: 'stop' });
    await sleep(1500); await sample('sau lệnh dừng');
    const ev = events(since).filter((x) => /FSM/.test(x.msg)).map((e) => ({ ms: e.ms, msg: e.msg }));
    return { operator_start_hold_http: denied.status, hold, steps, stop, fsm_events: ev };
  },
  async t11max() { // chạy liên tục KHÔNG gửi lệnh dừng: kiểm trần HOLD_MAX_S (600 s) của firmware, ở công suất thấp (mặc định 20 %)
    const admin = await login('quan-tri');
    const duty = Number(process.env.HOLD_DUTY || 20);
    await pumpIdle(admin);
    const d = await send(admin, { duty });
    const since = new Date(Date.now() - 1000).toISOString();
    const t0 = Date.now();
    const hold = await send(admin, { cmd: 'start_hold' });
    const timeline = []; let stopped = null;
    for (let n = 0; Date.now() - t0 < 700000; n++) {
      const t = await tele(admin);
      if (t?.pump && n % 15 === 0) timeline.push({ wall_s: Math.round((Date.now() - t0) / 1000), st: t.pump.st, el: t.pump.el, hold: t.pump.hold, msg: t.pump.msg });
      if (t?.pump && t.pump.st !== 'CHAY' && Date.now() - t0 > 5000) { stopped = { wall_s: +((Date.now() - t0) / 1000).toFixed(1), st: t.pump.st, msg: t.pump.msg, cool: t.pump.cool }; break; }
      await sleep(2000);
    }
    await sleep(2500);
    const ev = events(since).filter((x) => /FSM/.test(x.msg)).map((e) => ({ at: e.at, ms: e.ms, msg: e.msg }));
    const run = ev.find((x) => /-> CHAY/.test(x.msg)), stop = ev.find((x) => /CHAY -> /.test(x.msg));
    await send(admin, { duty: 60 }); // trả công suất về 60 %
    return { duty_used: duty, duty_cmd: d, hold, wall_s_to_stop: stopped?.wall_s ?? null, stopped, run_ms_device: run && stop ? stop.ms - run.ms : null, timeline, fsm_events: ev };
  },
  async t2() { // lỗi cảm biến mô phỏng bằng lệnh testFault (không phải rút dây thật)
    const admin = await login('quan-tri'); const op = await login('van-hanh');
    await pumpIdle(admin);
    await send(admin, { duty: 60 });
    const since = new Date(Date.now() - 1000).toISOString();
    await send(op, { cmd: 'start' });
    await sleep(2000);
    const fault = await send(admin, { testFault: 1 });
    await sleep(2500);
    const t1 = await tele(admin);
    const startWhileFault = await send(op, { cmd: 'start' });
    const clear = await send(admin, { testFault: 0 });
    const recovered = await until(async () => { const t = await tele(admin); return t.pump.st === 'DUNG' && t.code === 0 ? t : null; }, 15000, 600);
    const ev = events(since).map((e) => ({ ms: e.ms, lv: e.lv, msg: e.msg }));
    return { fault_cmd: fault, during_fault: { code: t1.code, valid: t1.valid, pump: t1.pump.st, msg: t1.pump.msg }, start_while_fault: startWhileFault, clear_cmd: clear, recovered: recovered && { code: recovered.code, pump: recovered.pump.st }, events: ev, note: 'Lỗi E2 được mô phỏng bằng lệnh testFault; chưa tháo dây DHT11 thật nên E1/E3 chưa đo.' };
  },
  async t6() { // luật thông gió bằng số đo thử testT
    const admin = await login('quan-tri'); const op = await login('van-hanh');
    const out = { steps: [] };
    await send(admin, { ledG: 0, fanDuty: 0 });
    await call(op, '/api/mode/' + DEV, { mode: 'auto' });
    const snap = async (label, t) => { const x = await tele(admin); out.steps.push({ label, t_hien_thi: x.t, src: x.src, ledG: x.ledG, fanDuty: x.fanDuty, fan_by: x.fan?.by }); };
    await send(admin, { testT: 31 });
    await until(async () => (await tele(admin)).ledG === 1, 30000, 800);
    await snap('testT=31 (>= 30)');
    await send(admin, { testT: 29 }); await sleep(12000);
    await snap('testT=29 (vùng trễ, giữ nguyên)');
    await send(admin, { testT: 27.5 });
    await until(async () => (await tele(admin)).ledG === 0, 40000, 800);
    await snap('testT=27.5 (<= 28)');
    await send(admin, { testT: null });
    await call(op, '/api/mode/' + DEV, { mode: 'manual' });
    await send(admin, { ledG: 0, fanDuty: 0 });
    const rl = (await call(admin, `/api/rules/${DEV}`)).body.log.slice(0, 12).map((r) => ({ at: r.at || r.ts, decision: r.decision, reason: r.reason, t: r.t }));
    return { ...out, rule_log_moi_nhat: rl, note: 'Số đo là giá trị thử (testT) đẩy qua đường điều khiển thật; không hơ nóng cảm biến.' };
  },
  async t7() { // phân quyền với thiết bị thật
    const v = await login('xem'), op = await login('van-hanh'), ad = await login('quan-tri');
    const r = {};
    r.viewer_ledR = (await call(v, `/api/cmd/${DEV}`, { ledR: 1 })).status;
    r.viewer_start = (await call(v, `/api/cmd/${DEV}`, { cmd: 'start' })).status;
    r.unauth_ledR = (await call('', `/api/cmd/${DEV}`, { ledR: 1 })).status;
    r.operator_th = (await call(op, `/api/cmd/${DEV}`, { th: 28 })).status;
    r.operator_start_hold = (await call(op, `/api/cmd/${DEV}`, { cmd: 'start_hold' })).status;
    r.operator_calT = (await call(op, `/api/cmd/${DEV}`, { calT: 0 })).status;
    r.viewer_audit = (await call(v, '/api/audit')).status;
    r.operator_ledArray_ok = (await send(op, { ledArray: 0 })).status;
    r.admin_audit = (await call(ad, '/api/audit?n=15')).status;
    const audit = (await call(ad, '/api/audit?n=15')).body.audit.filter((a) => a.result !== 'sent' && a.result !== 'ok').slice(0, 8).map((a) => ({ user: a.user, role: a.role, action: a.action, result: a.result }));
    return { http: r, audit_tu_choi: audit };
  },
};

const order = process.argv.slice(2).length ? process.argv.slice(2) : ['t7', 't4', 't5', 't3', 't11', 't2', 't6'];
for (const name of order) {
  if (!PHASES[name]) { console.log('khong co pha', name); continue; }
  const started = new Date().toISOString();
  try { save(name, { started, dev: DEV, ...(await PHASES[name]()) }); } catch (e) { save(name, { started, error: e.message }); }
  await sleep(1500);
}

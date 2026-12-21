// Trình giả lập thiết bị ESP32 nhà kính (Farm House Rev 1.0.1) để thử nghiệm toàn bộ hệ thống khi chưa cắm board.
import { connectMqtt } from '../mqtt-client.js';
import { resolveMqtt } from '../mqtt-config.js';

const BASE = (process.env.MQTT_BASE || 'vju/nhakinh').replace(/\/+$/, '');
const NAME = process.env.SIM_DEVICE || 'sim-01';
const T = `${BASE}/${NAME}`;
const MQTT = resolveMqtt(NAME, { userEnv: 'SIM_USER', passEnv: 'SIM_PASS' });
const URL_ = MQTT.url;
const ST = ['DUNG', 'CHAY', 'LOI'];
const BUF_N = 30, DEDUP_N = 16, FAN_LEASE_S = 90;
const HOLD_MAX_S = Number(process.env.SIM_HOLD_MAX_S || 600);   // giống HOLD_MAX_S của firmware

const s = {
  song: -1, t: 28.4, h: 64, ledR: 0, ledG: 0, ledArray: 0, fanDuty: 0,
  auto: 0, th: 30, pst: 0, duty: 60, lim: 15, cd: 10,
  since: 0, coolUntil: 0, msg: 'Khoi dong: tai tat (DUNG)', rx: 0,
  boot: Math.floor(Date.now() / 1000) % 65536, lock: 0, fanAuto: false,
  calT: 0, calH: 0, leaseUntil: 0, testT: null, fault: 0, period: 5, seq: 0,
  rain: 4, rainLeft: 0, testRain: null, // mưa: % ướt của tấm YL-83 (0 khô, 100 ướt đẫm)
};
const t0 = Date.now();
const ring = [];
let dropped = 0, replayed = 0;
const seen = new Map();
let outageUntil = 0;

const client = connectMqtt(URL_, {
  username: MQTT.username,
  password: MQTT.password,
  ...MQTT.tls,
  clientId: `nhakinh-${NAME}`,
  keepalive: 15,
  will: { topic: `${T}/status`, payload: 'offline', qos: 1, retain: true },
});

const up = () => client.connected && Date.now() >= outageUntil;

function event(lv, msg) {
  console.log(`[SIM:${NAME}][${lv}] ${msg}`);
  if (up()) client.publish(`${T}/event`, JSON.stringify({ lv, boot: s.boot, ms: Date.now() - t0, msg }));
}

function setState(p, why) {
  s.msg = `${ST[s.pst]} -> ${ST[p]}: ${why}`;
  event(p === 2 ? 'E' : 'I', `FSM ${s.msg}`);
  s.pst = p;
  if (p !== 1) s.hold = false;
  s.since = Date.now();
}

const code = () => (s.fault ? 2 : 0);
const temp = () => (s.fault ? null : s.testT ?? Math.round((s.t + s.calT) * 10) / 10);
const humid = () => Math.round(Math.min(100, Math.max(0, s.h + s.calH)));

function fanSafety() {
  if (!s.fanAuto || !s.ledG) return;
  const why = s.lock ? 'khoa an toan'
    : code() ? 'loi cam bien'
    : s.pst === 2 ? 'may bom dang LOI'
    : Date.now() >= s.leaseUntil ? 'het han lease lenh tu dong' : null;
  if (!why) return;
  s.ledG = 0;
  s.fanDuty = 0;
  s.fanAuto = false;
  event('W', `Node tat quat/LED xanh: ${why}`);
}

function telemetry() {
  const now = Date.now();
  // Biến thiên nhiệt ẩm tự nhiên theo trạng thái bơm/quạt/đèn
  const dT = (Math.random() - 0.48) * 0.35 + (s.pst === 1 ? -0.15 : 0) + (s.fanDuty > 0 ? -0.2 : 0.05) + (s.ledArray > 0 ? 0.04 : 0);
  const dH = (Math.random() - 0.5) * 1.5 + (s.pst === 1 ? 0.9 : -0.15);
  s.t = Math.round(Math.min(45, Math.max(15, s.t + dT)) * 10) / 10;
  s.h = Math.round(Math.min(95, Math.max(30, s.h + dH)));

  // Cảm biến mưa giả lập: thỉnh thoảng có một trận mưa 1-2 phút; testRain (quản trị) ép giá trị cố định.
  if (s.testRain == null) {
    if (s.rainLeft > 0) s.rainLeft--;
    else if (Math.random() < 0.015) s.rainLeft = 12 + Math.floor(Math.random() * 14);
    const target = s.rainLeft > 0 ? 55 + Math.random() * 35 : 3;
    s.rain += Math.max(-15, Math.min(15, target - s.rain)) + (Math.random() - 0.5) * 2;
  } else s.rain = s.testRain;
  s.rain = Math.min(100, Math.max(0, s.rain));

  const t = temp();
  if (s.auto && t != null) {
    s.ledR = t >= s.th ? 1 : t <= s.th - 1 ? 0 : s.ledR;
    s.ledG = s.ledR ? 0 : 1;
    s.fanDuty = s.ledG ? 80 : 0;
  }
  if (s.pst === 1 && !s.hold && now - s.since >= s.lim * 1000) {
    s.coolUntil = now + s.cd * 1000;
    setState(0, `het gio ${s.lim}s, nghi ${s.cd}s`);
  }
  if (s.pst === 1 && s.hold && now - s.since >= HOLD_MAX_S * 1000) {
    s.coolUntil = now + s.cd * 1000;
    setState(0, `chay lien tuc het tran ${HOLD_MAX_S}s, nghi ${s.cd}s`);
  }
  fanSafety();
  const seq = ++s.seq;
  const rec = { dev: NAME, boot: s.boot, seq, up_ms: now - t0, ts: now, valid: !code(), t, h: s.fault ? null : humid(), code: code() };
  if (!up()) {
    if (ring.length === BUF_N) { ring.shift(); dropped++; }
    ring.push(rec);
    return;
  }
  client.publish(`${T}/telemetry`, JSON.stringify({
    ...rec,
    src: s.testT != null ? 'test' : 'sim',
    ledR: s.ledR,
    ledG: s.ledG,
    ledArray: s.ledArray,
    fanDuty: s.fanDuty,
    auto: s.auto,
    th: s.th,
    song: s.song,
    rain: Math.round(s.rain),
    pump: {
      st: ST[s.pst], duty: s.duty, out: s.pst === 1 ? s.duty : 0, lim: s.lim, cd: s.cd,
      el: s.pst === 1 ? Math.floor((now - s.since) / 1000) : 0,
      hold: s.hold ? 1 : 0,
      cool: Math.max(0, Math.ceil((s.coolUntil - now) / 1000)),
      msg: s.msg,
    },
    lock: s.lock,
    cal: { t: s.calT, h: s.calH },
    fan: { by: s.fanAuto ? 'auto' : 'manual', lease: s.fanAuto && s.ledG ? Math.max(0, Math.round((s.leaseUntil - now) / 1000)) : 0 },
    buf: { n: ring.length, max: BUF_N, drop: dropped, replay: replayed },
    period: s.period,
    rssi: -52 - Math.floor(Math.random() * 12),
    up: Math.floor((now - t0) / 1000),
    rx: s.rx,
  }));
}

function flush() {
  while (ring.length && up()) {
    client.publish(`${T}/telemetry`, JSON.stringify({ ...ring.shift(), replay: 1 }));
    replayed++;
    if (!ring.length) event('I', `Da gui bu xong (${replayed} ban ghi, bo ${dropped})`);
  }
}

let timer = setInterval(telemetry, s.period * 1000);

function apply(c, isAuto) {
  let rej = '';
  const R = (why) => { rej ||= why; };
  if (isAuto && s.lock) return 'dang khoa an toan';
  if (isAuto && code()) return 'loi cam bien';
  if (isAuto && s.pst === 2) return 'may bom dang LOI';
  if (isAuto && s.auto) return 'xung dot: auto tai node dang bat';
  if ('auto' in c) s.auto = +c.auto ? 1 : 0;
  if ('th' in c) s.th = +c.th;
  for (const [k, lim] of [['calT', 10], ['calH', 30]]) {
    if (k in c) {
      const v = Number(c[k]);
      if (Number.isFinite(v) && Math.abs(v) <= lim) s[k] = Math.round(v * 10) / 10;
      else R(`${k} phai tu -${lim} den ${lim}`);
    }
  }
  if (!s.auto) {
    if ('ledR' in c) s.ledR = +c.ledR ? 1 : 0;
    if ('ledG' in c) s.ledG = +c.ledG ? 1 : 0;
    if ('fanDuty' in c) {
      const fd = Number(c.fanDuty);
      if (Number.isInteger(fd) && fd >= 0 && fd <= 100) s.fanDuty = fd;
      else R('fanDuty phai 0-100');
    }
  } else if ('ledR' in c || 'ledG' in c || 'fanDuty' in c) {
    R('che do tu dong tai node dang quan ly LED/Quat');
  }
  if ('ledG' in c && !s.auto) {
    s.fanAuto = isAuto && !!s.ledG;
    if (s.fanAuto) s.leaseUntil = Date.now() + (Number(c.lease) >= 10 ? +c.lease : FAN_LEASE_S) * 1000;
  }
  if ('play' in c && +c.play >= 0 && +c.play <= 3) {
    s.song = +c.play;
    clearTimeout(s.songTimer);
    s.songTimer = setTimeout(() => { s.song = -1; telemetry(); }, s.song === 3 ? 1000 : 8000);
  }
  if ('stop' in c) { s.song = -1; clearTimeout(s.songTimer); }
  if ('ledArray' in c) s.ledArray = Math.max(0, Math.min(2, +c.ledArray | 0));
  for (const [k, lo, hi] of [['duty', 1, 100], ['lim', 3, 300], ['cd', 0, 600]]) {
    if (k in c) {
      if (Number.isInteger(c[k]) && c[k] >= lo && c[k] <= hi) s[k] = c[k];
      else R(`${k} sai`);
    }
  }
  if ('lock' in c) {
    s.lock = +c.lock ? 1 : 0;
    event(s.lock ? 'W' : 'I', `${s.lock ? 'Bat' : 'Mo'} khoa an toan`);
    if (s.lock && s.pst === 1) setState(0, 'khoa an toan');
    fanSafety();
  }
  if ('testT' in c) {
    s.testT = c.testT == null ? null : +c.testT;
    event('W', `Du lieu thu: ${s.testT == null ? 'tat' : 't=' + s.testT + ' C'}`);
  }
  if ('testRain' in c) {
    if (c.testRain === null) s.testRain = null;
    else if (Number.isFinite(+c.testRain) && +c.testRain >= 0 && +c.testRain <= 100) s.testRain = +c.testRain;
    else R('testRain phai 0-100 hoac null');
    event('W', `Du lieu mua thu: ${s.testRain == null ? 'tat' : s.testRain + '%'}`);
  }
  if ('testFault' in c) s.fault = +c.testFault ? 1 : 0;
  if ('period' in c) {
    if (Number.isInteger(c.period) && c.period >= 1 && c.period <= 60) {
      s.period = c.period;
      clearInterval(timer);
      timer = setInterval(telemetry, s.period * 1000);
    } else R('period phai 1-60 s');
  }
  const hold = c.cmd === 'start_hold';
  const start = c.cmd === 'start' || hold || c.pump === 1;
  const stop = c.cmd === 'stop' || c.pump === 0;
  if (stop && s.pst === 1) setState(0, 'lenh dung');
  if (start) {
    const left = Math.ceil((s.coolUntil - Date.now()) / 1000);
    const why = s.lock ? 'dang khoa an toan'
      : s.pst === 1 ? 'dang CHAY, khong gia han'
      : s.pst === 2 ? 'dang LOI'
      : left > 0 ? `dang nghi, con ${left}s` : '';
    if (why) { event('W', `Giu ${ST[s.pst]}, tu choi: ${why}`); R(why); }
    else {
      setState(1, hold ? `lenh chay lien tuc, duty ${s.duty}%` : `lenh chay, duty ${s.duty}%, toi da ${s.lim}s`);
      s.hold = hold;
    }
  }
  if ('outage' in c) {
    const n = +c.outage;
    if (!(n >= 5 && n <= 600)) R('outage phai 5-600 s');
    else setTimeout(() => outage(n), 300);
  }
  return rej;
}

function outage(sec) {
  event('W', `Gia lap mat mang ${sec}s`);
  outageUntil = Date.now() + sec * 1000;
  client.options.reconnectPeriod = sec * 1000;
  client.stream.destroy();
  setTimeout(() => { client.options.reconnectPeriod = 3000; }, sec * 1000 + 100);
}

client.on('connect', () => {
  console.log(`Gia lap ${NAME}: da ket noi ${URL_}, topic ${T}/#`);
  client.publish(`${T}/status`, 'online', { qos: 1, retain: true });
  client.subscribe(`${T}/cmd`, { qos: 1 });
  event('I', `ESP32 gia lap ket noi (${NAME})`);
  flush();
  telemetry();
});

client.on('message', (_topic, buf) => {
  if (!up()) return;
  s.rx++;
  let c;
  try { c = JSON.parse(buf); } catch { return; }
  if (!c || typeof c !== 'object' || Array.isArray(c)) return;
  const id = typeof c.cmd_id === 'string' ? c.cmd_id.replace(/[^\w.-]/g, '').slice(0, 40) : '';
  const isAuto = c.src === 'auto';
  const ack = (status, reason = '') => id && client.publish(`${T}/ack`, JSON.stringify({
    cmd_id: id, status, reason, boot: s.boot, up_ms: Date.now() - t0,
    state: { ledR: s.ledR, ledG: s.ledG, ledArray: s.ledArray, fanDuty: s.fanDuty, pump: ST[s.pst], lock: s.lock },
    sim: 1,
  }), { qos: 1 });

  if (id && seen.has(id)) {
    event('W', `Lenh trung ${id}, khong chay lai`);
    return ack('duplicate', seen.get(id));
  }
  const rej = apply(c, isAuto);
  if (id) {
    seen.set(id, rej ? 'rejected' : 'applied');
    if (seen.size > DEDUP_N) seen.delete(seen.keys().next().value);
  }
  ack(rej ? 'rejected' : 'applied', rej);
  telemetry();
});

client.on('error', (e) => console.log('SIM MQTT loi:', e.message));

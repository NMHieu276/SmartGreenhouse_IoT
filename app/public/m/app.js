// App di động nhà kính IoT (trang /m/ trong APK). Dùng chung máy chủ, đăng nhập, phân quyền, SSE /stream và API lệnh với trang web.
// Mọi lệnh đều đi qua POST /api/cmd/<thiết bị>: máy chủ kiểm quyền và ESP32 phải ack đúng cmd_id mới tính là đã xác nhận.
import { applyMessage, connectionState, controlAllowed } from '/ui-state.js';
import { createTwin, PARTS, webglAvailable } from '/twin3d.js';
import { initExport, EXPORT_FIELDS } from '/export-ui.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

let state = { broker: false, devices: {} };
let streamOpen = false;
let me = null;
let current = null;
let pending = 0;
let lastSentId = null;
let es = null;
let twin = null;
let tab = 'home';
let installEvent = null;
let sessionCheck = 0;
try { current = localStorage.getItem('dev'); } catch {}
const cmds = new Map();

const PUMP_NAMES = { DUNG: 'Đã dừng', CHAY: 'Đang chạy', LOI: 'Có lỗi' };
const CMD_LABEL = { pending: 'Đang chờ', applied: 'Đã xác nhận', rejected: 'Bị từ chối', timeout: 'Quá hạn', duplicate: 'Trùng' };
const SENSOR_ERR = { 1: 'Uno không phản hồi qua I2C', 2: 'DHT11 đọc lỗi (kiểm tra dây/nguồn cảm biến)', 3: 'số đo ngoài dải DHT11 (0–50 °C, 0–100 %)' };
const SONGS = ['Happy Birthday', 'Twinkle Twinkle', 'Jingle Bells', 'Bíp'];
const T_MIN = 15;
const T_MAX = 40;
const pct = (v, lo, hi) => Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100));
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('vi-VN');
const buzz = (p) => { try { navigator.vibrate?.(p); } catch {} };

// ---------- thông báo nổi ----------
let toastTimer = 0;
function toast(text, error = false) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.toggle('error', error);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), error ? 6000 : 3500);
}

// ---------- đăng nhập ----------
function showLogin(msg = '') {
  me = null;
  es?.close();
  es = null;
  streamOpen = false;
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#lMsg').textContent = msg;
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#lBtn');
  btn.disabled = true;
  $('#lMsg').textContent = '';
  try {
    const r = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: $('#lUser').value.trim(), pass: $('#lPass').value }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.err || `Lỗi ${r.status}`);
    $('#lPass').value = '';
    await boot();
  } catch (err) {
    $('#lMsg').textContent = err.message === 'Failed to fetch' ? 'Không kết nối được máy chủ.' : err.message;
  } finally {
    btn.disabled = false;
  }
});

$('#logout').onclick = async () => {
  try { await fetch('/api/logout', { method: 'POST' }); } catch {}
  showLogin();
};

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (r.status === 401) { showLogin('Phiên đăng nhập đã hết, hãy đăng nhập lại.'); throw new Error('chưa đăng nhập'); }
  return { status: r.status, ok: r.ok, body: await r.json().catch(() => ({})) };
}

// ---------- dữ liệu ----------
const view = () => {
  const device = state.devices[current];
  return { device, tele: device?.tele, connection: connectionState(state, device, streamOpen), rule: state.rule };
};

function ensureDevice() {
  const names = Object.keys(state.devices).sort();
  const before = current;
  if (!names.includes(current)) current = names.find((n) => state.devices[n].status === 'online') || names[0] || null;
  const sel = $('#devSel');
  const sig = JSON.stringify(names);
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    sel.replaceChildren(...(names.length ? names.map((n) => new Option(n, n)) : [new Option('Chưa có thiết bị', '')]));
  }
  sel.value = current || '';
  sel.disabled = !names.length;
  if (current !== before) onDeviceChanged();
}

function onDeviceChanged() {
  try { if (current) localStorage.setItem('dev', current); } catch {}
  cmds.clear();
  lastSentId = null;
  renderCmds();
  loadCmds();
}
{
  const box = $('#exportBox');
  box.querySelector('.export-form').innerHTML = EXPORT_FIELDS + '<button class="btn primary" data-ex="go" type="button">Tải về</button>';
  initExport(box, () => current || '');
}
$('#devSel').onchange =(e) => { current = e.target.value; onDeviceChanged(); render(); };

async function loadCmds() {
  const dev = current;
  if (!dev) return;
  try {
    const r = await api('/api/commands/' + encodeURIComponent(dev));
    if (dev !== current) return;
    for (const row of (r.body.commands || []).reverse()) cmds.set(row.cmd_id, row);
    renderCmds();
  } catch {}
}

function connect() {
  es?.close();
  es = new EventSource('/stream');
  es.onmessage = (event) => {
    try {
      const m = JSON.parse(event.data);
      streamOpen = true;
      if (m.kind === 'mode' && state.devices[m.dev]) state.devices[m.dev].mode = m.data.mode;
      if (m.kind === 'cmd' && m.dev === current) {
        cmds.set(m.data.cmd_id, m.data);
        renderCmds();
        if (m.data.cmd_id === lastSentId) report(m.data);
      }
      state = applyMessage(state, m);
      if (m.kind === 'snapshot' || m.kind === 'status') ensureDevice();
      else if (m.dev && !state.devices[current]) ensureDevice();
      render();
      if (tab === 'hist' && m.kind === 'telemetry' && m.dev === current) drawChart();
    } catch (error) { console.warn('SSE', error); }
  };
  es.onerror = async () => {
    streamOpen = false;
    render();
    if (Date.now() - sessionCheck < 4000) return;
    sessionCheck = Date.now();
    try { const r = await fetch('/api/me'); if (r.status === 401) showLogin('Phiên đăng nhập đã hết, hãy đăng nhập lại.'); } catch {}
  };
}

// ---------- gửi lệnh ----------
function report(r) {
  if (r.status === 'applied') { toast(`${current} đã xác nhận sau ${r.latency_ms} ms.${r.reason ? ' ' + r.reason : ''}`); buzz(20); }
  else if (r.status === 'rejected') { toast(`${current} từ chối lệnh: ${r.reason || 'không rõ'}.`, true); buzz([30, 40, 30]); }
  else if (r.status === 'duplicate') toast(`${current} báo lệnh trùng, không chạy lại.`);
  else if (r.status === 'timeout') { toast(`Quá hạn: chưa nhận xác nhận từ ${current}.`, true); buzz([30, 40, 30]); }
}

async function send(cmd, kind = '') {
  const v = view();
  if (!['lockOn', 'lockOff'].includes(kind) && !controlAllowed(v.connection, v.tele, kind, pending > 0)) {
    toast('Không thể gửi lệnh ở trạng thái hiện tại.', true);
    return;
  }
  buzz(12);
  const target = current;
  pending++;
  toast(`Đang gửi lệnh tới ${target}…`);
  render();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch('/api/cmd/' + encodeURIComponent(target), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cmd), signal: ctl.signal,
    });
    if (r.status === 401) { showLogin('Phiên đăng nhập đã hết, hãy đăng nhập lại.'); return; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.err || `HTTP ${r.status}`);
    // Ack có thể về trước phản hồi HTTP: không ghi đè trạng thái mới hơn bằng bản 'pending' cũ.
    if (!cmds.has(j.cmd.cmd_id)) cmds.set(j.cmd.cmd_id, j.cmd);
    lastSentId = j.cmd.cmd_id;
    renderCmds();
    const row = cmds.get(lastSentId);
    if (row.status === 'pending') toast(`Đã gửi, chờ ${target} xác nhận…`);
    else report(row);
  } catch (e) {
    toast(`Lỗi gửi lệnh: ${e.name === 'AbortError' ? 'quá thời gian chờ' : e.message}`, true);
    buzz([30, 40, 30]);
  } finally {
    clearTimeout(timer);
    pending--;
    render();
  }
}

async function setMode(mode) {
  buzz(12);
  try {
    const r = await api('/api/mode/' + encodeURIComponent(current), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
    });
    toast(r.ok ? `Đã chuyển luật máy chủ sang ${mode === 'auto' ? 'TỰ ĐỘNG' : 'THỦ CÔNG'}.` : `Lỗi đổi chế độ: ${r.body.err || r.status}`, !r.ok);
  } catch {}
}

async function resend(id) {
  try {
    const r = await api('/api/cmd/' + encodeURIComponent(current), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resend: id }),
    });
    if (r.ok && r.body.cmd) { cmds.set(r.body.cmd.cmd_id, r.body.cmd); lastSentId = r.body.cmd.cmd_id; renderCmds(); toast('Đã gửi lại lệnh, chờ xác nhận…'); }
    else toast(`Không gửi lại được: ${r.body.err || r.status}`, true);
  } catch {}
}

// ---------- gắn nút ----------
const isRun = () => view().tele?.pump?.st === 'CHAY';
const fanOn = () => (view().tele?.fanDuty ?? 0) > 0;
$('#pStart').onclick = () => send({ cmd: 'start' }, 'start');
const dutySlider = $('#dutySlider');
dutySlider.oninput = () => { $('#dutyVal').textContent = dutySlider.value + '%'; };
dutySlider.onchange = () => send({ duty: +dutySlider.value }, 'duty');
$('#pStartHold').onclick = () => {
  if (confirm('Bơm sẽ chạy liên tục đến khi bạn bấm Dừng bơm. Để an toàn, thiết bị tự dừng sau 10 phút hoặc khi mất liên lạc quá 60 giây. Tiếp tục?')) send({ cmd: 'start_hold' }, 'startHold');
};
$('#pStop').onclick = () => send({ cmd: 'stop' }, 'stopPump');
$('#qPump').onclick = () => (isRun() ? send({ cmd: 'stop' }, 'stopPump') : send({ cmd: 'start' }, 'start'));
$('#qFan').onclick = () => send({ fanDuty: fanOn() ? 0 : 80 }, 'fanDuty');
for (const b of $$('[data-fan]')) b.onclick = () => send({ fanDuty: +b.dataset.fan }, 'fanDuty');
for (const b of $$('[data-arr]')) b.onclick = () => send({ ledArray: +b.dataset.arr });
for (const b of $$('.sw[data-k]')) b.onclick = () => send({ [b.dataset.k]: view().tele?.[b.dataset.k] ? 0 : 1 }, b.dataset.k);
for (const b of $$('[data-mode]')) b.onclick = () => setMode(b.dataset.mode);
$('#lockOn').onclick = () => { if (confirm('Khóa an toàn: dừng bơm và từ chối lệnh tự động. Tiếp tục?')) send({ lock: 1 }, 'lockOn'); };
$('#lockOff').onclick = () => { if (confirm('Mở khóa an toàn?')) send({ lock: 0 }, 'lockOff'); };

SONGS.forEach((name, i) => {
  const b = document.createElement('button');
  b.textContent = '♪ ' + name;
  b.dataset.song = i;
  b.onclick = () => send({ play: i }, 'song');
  $('#songs').append(b);
});
{
  const b = document.createElement('button');
  b.textContent = 'Tắt âm thanh';
  b.dataset.song = 'stop';
  b.onclick = () => send({ stop: 1 }, 'song');
  $('#songs').append(b);
}

// ---------- tab ----------
function setTab(name) {
  tab = name;
  for (const b of $$('.tabbar button')) b.classList.toggle('on', b.dataset.tab === name);
  for (const s of $$('.tab')) s.classList.toggle('on', s.id === 'tab-' + name);
  $('main').scrollTo({ top: 0 });
  if (name === 'hist') requestAnimationFrame(drawChart);
  render();
}
for (const b of $$('.tabbar button')) b.onclick = () => setTab(b.dataset.tab);

// ---------- mô hình 3D ----------
function startTwin() {
  if (twin) return;
  if (!webglAvailable()) {
    $('#twinMsg').textContent = 'Thiết bị không hỗ trợ WebGL nên không vẽ được mô hình 3D.';
    $('#twinMsg').hidden = false;
    return;
  }
  twin = createTwin({
    canvas: $('#twinCanvas'),
    compact: true,
    getView: view,
    getRule: () => view().rule,
    onSelect: (key) => { const p = PARTS[key]; if (p) { $('#inspTitle').textContent = p[0]; $('#inspText').textContent = p[1]; } buzz(8); },
    onStats: ({ water }) => { $('#wBar').style.width = `${Math.round(water)}%`; $('#wPct').textContent = `${Math.round(water)}%`; },
  });
  for (const b of $$('#cams button')) {
    b.onclick = () => { twin?.setCam(b.dataset.cam); for (const x of $$('#cams button')) x.classList.toggle('on', x === b); };
  }
}

// ---------- vẽ giao diện ----------
const setDisabled = (el, off) => { el.disabled = !!off; };
let lastAlertKeys = new Set();

function alertsOf(x, c, device, r) {
  const items = [];
  const add = (key, level, text) => items.push({ key, level, text });
  if (!x) return items;
  const onAt = r.onAt;
  if (x.code) add('code', 'bad', `Cảm biến lỗi E${x.code}: ${SENSOR_ERR[x.code] || 'không đọc được số đo'}. Bơm bị chặn cho đến khi đọc lại được.`);
  if (x.pump?.st === 'LOI') add('pump', 'bad', `Máy bơm đang ở trạng thái LỖI${x.pump.msg ? ': ' + x.pump.msg : ''}.`);
  if (x.lock) add('lock', 'warn', 'Khóa an toàn đang bật: bơm dừng, mọi lệnh tự động bị từ chối. Chỉ quản trị được mở khóa.');
  if (x.buf?.n > 0) add('buf', 'warn', `Thiết bị đang đệm ${x.buf.n}/${x.buf.max} bản ghi do mất kết nối; sẽ gửi bù khi có mạng.`);
  if (x.src === 'test' || x.src === 'sim_fault') add('test', 'warn', 'Thiết bị đang phát DỮ LIỆU THỬ / giả lỗi, không phải số đo thực của cảm biến.');
  if (typeof x.t === 'number' && x.t >= onAt && device?.mode !== 'auto' && !x.ledG) add('hot', 'info', `Nhiệt độ ${x.t}°C đã vượt ${onAt}°C nhưng luật tự động đang ở chế độ thủ công, quạt không tự bật.`);
  return items;
}

function notifyNew(items) {
  const keys = new Set(items.filter((i) => i.level !== 'info').map((i) => i.key));
  const fresh = items.filter((i) => i.level !== 'info' && !lastAlertKeys.has(i.key));
  lastAlertKeys = keys;
  if (!fresh.length || !document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
  for (const it of fresh) {
    const opts = { body: it.text, tag: 'ghs-' + it.key, icon: '/m/icons/icon-192.png' };
    navigator.serviceWorker?.ready.then((reg) => reg.showNotification(`Nhà kính ${current || ''}`, opts)).catch(() => new Notification('Nhà kính IoT', opts));
  }
}

function render() {
  if (!me) return;
  const { device, tele: x, connection: c } = view();
  const r = { onAt: state.rule?.onAt ?? 30, offAt: state.rule?.offAt ?? 28 };
  const can = me.can || {};
  const auto = device?.mode === 'auto';
  const live = !!x && c.ready;
  const hasT = typeof x?.t === 'number' && Number.isFinite(x.t);
  const hasH = typeof x?.h === 'number' && Number.isFinite(x.h);
  const fanDuty = x?.fanDuty ?? 0;
  const p = x?.pump || {};

  // kết nối
  $('#topSub').textContent = current ? `${current} · ${c.label}` : c.label;
  $('#conn').dataset.tone = c.tone;
  $('#connLabel').textContent = c.label;
  $('#connDetail').textContent = c.ready ? `${c.detail} Cập nhật ${Math.round(c.age / 1000)} giây trước.` : c.detail;

  // nhiệt độ / độ ẩm
  $('#vTemp').textContent = hasT ? x.t : '--';
  $('#vHum').textContent = hasH ? x.h : '--';
  $('#zCool').style.width = pct(r.offAt, T_MIN, T_MAX) + '%';
  $('#zMid').style.width = (pct(r.onAt, T_MIN, T_MAX) - pct(r.offAt, T_MIN, T_MAX)) + '%';
  $('#zHot').style.width = (100 - pct(r.onAt, T_MIN, T_MAX)) + '%';
  $('#sOff').textContent = r.offAt + '°';
  $('#sOn').textContent = r.onAt + '°';
  const mark = $('#tMark');
  mark.style.opacity = hasT ? '1' : '0';
  if (hasT) mark.style.left = pct(x.t, T_MIN, T_MAX) + '%';
  let st = 'none';
  let verdict = 'Chờ cảm biến';
  if (x?.code) { st = 'bad'; verdict = 'Cảm biến lỗi'; }
  else if (hasT) {
    if (x.t >= r.onAt) { st = 'hot'; verdict = `Nóng (≥ ${r.onAt}°C)`; }
    else if (x.t <= r.offAt) { st = 'cool'; verdict = `Mát (≤ ${r.offAt}°C)`; }
    else { st = 'mid'; verdict = 'Vùng trễ (giữ nguyên)'; }
    if (!live) { st = 'warn'; verdict = 'Số liệu cũ'; }
  }
  $('#cTemp').dataset.state = st;
  $('#tVerdict').textContent = verdict;
  $('#tRain').textContent = typeof x?.rain === 'number' ? (x.rain >= 30 ? `Cảm biến mưa: ĐANG MƯA (${Math.round(x.rain)}% ướt)` : `Cảm biến mưa: trời khô (${Math.round(x.rain)}% ướt)`) : '';
  $('#tMeta').textContent = x ? (x.code ? `Mã lỗi E${x.code}` : 'DHT11 hoạt động tốt') + (device?.via && device.via !== 'mqtt' ? ` · qua ${device.via.toUpperCase()}` : '') : '';

  // bơm / quạt (thẻ nhỏ trên Tổng quan + tab Điều khiển)
  const run = p.st === 'CHAY';
  const pumpState = !x ? 'none' : p.st === 'LOI' ? 'bad' : run ? 'run' : p.cool > 0 ? 'warn' : 'ok';
  const pumpBar = run && p.hold ? 100 : run && p.lim ? pct(p.el, 0, p.lim) : p.st === 'LOI' ? 100 : p.cool > 0 && p.cd ? pct(p.cd - p.cool, 0, p.cd) : 0;
  const pumpInfo = !x ? 'Chờ trạng thái' : run ? (p.hold ? `PWM ${p.out}% · chạy liên tục ${p.el} giây` : `PWM ${p.out}% · chạy ${p.el}/${p.lim} giây`) : p.st === 'LOI' ? 'Bơm bị khóa do lỗi' : p.cool > 0 ? `Nghỉ bảo vệ, còn ${p.cool} giây` : 'Sẵn sàng';
  const barCls = 'progress' + (p.st === 'LOI' ? ' bad' : !run && p.cool > 0 ? ' warn' : '');
  $('#cPump').dataset.state = pumpState;
  $('#pumpName').textContent = PUMP_NAMES[p.st] || '--';
  $('#pBar').style.width = pumpBar + '%';
  $('#pBar').parentElement.className = barCls;
  $('#pumpInfo').textContent = pumpInfo;
  $('#cPumpName').textContent = PUMP_NAMES[p.st] || '--';
  $('#cPumpInfo').textContent = pumpInfo;
  $('#cpBar').style.width = pumpBar + '%';
  $('#cpBar').parentElement.className = barCls;

  $('#cFan').dataset.state = !x ? 'none' : fanDuty > 0 ? 'run' : 'ok';
  $('#fanName').textContent = !x ? '--' : fanDuty > 0 ? `${fanDuty}%` : 'Đang tắt';
  $('#fBar').style.width = fanDuty + '%';
  $('#fanInfo').textContent = !x ? 'Chờ trạng thái' : x.fan?.by === 'auto' && fanDuty > 0 ? `Luật tự động giữ · còn ${x.fan.lease} giây` : fanDuty > 0 ? 'Chạy thủ công' : 'Motor 2 · PWM';

  // cảnh báo
  const items = alertsOf(x, c, device, r);
  const box = $('#alerts');
  const sig = JSON.stringify(items);
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.replaceChildren(...items.map((it) => {
      const row = document.createElement('div');
      const ico = document.createElement('span');
      const text = document.createElement('span');
      row.className = 'alert-item ' + it.level;
      ico.className = 'ico';
      ico.textContent = it.level === 'info' ? 'i' : '!';
      text.textContent = it.text;
      row.append(ico, text);
      return row;
    }));
    notifyNew(items);
  }
  box.hidden = !items.length;

  // điều khiển: quyền + trạng thái cho phép
  const ok = (kind, need = 'control') => !!can[need] && controlAllowed(c, x, kind, pending > 0);
  if (document.activeElement !== dutySlider && pending === 0) {
    dutySlider.value = p.duty ?? 60;
    $('#dutyVal').textContent = x && p.duty != null ? p.duty + '%' : '--%';
  }
  setDisabled(dutySlider, !ok('duty'));
  setDisabled($('#pStart'), !ok('start'));
  $('#pStart').textContent = `Chạy ${p?.lim ?? 15} giây`;
  setDisabled($('#pStartHold'), !ok('startHold', 'configure'));
  setDisabled($('#pStop'), !ok('stopPump'));
  $('#qPump').textContent = run ? 'Dừng bơm' : 'Tưới nước';
  setDisabled($('#qPump'), run ? !ok('stopPump') : !ok('start'));
  $('#qFan').textContent = fanDuty > 0 ? 'Tắt quạt' : 'Bật quạt 80%';
  setDisabled($('#qFan'), !ok('fanDuty') || auto);
  for (const b of $$('[data-fan]')) { setDisabled(b, !ok('fanDuty') || auto); b.classList.toggle('on', live && +b.dataset.fan === fanDuty); }
  for (const b of $$('[data-arr]')) { setDisabled(b, !ok('ledArray')); b.classList.toggle('on', live && +b.dataset.arr === (x?.ledArray ?? 0)); }
  for (const b of $$('.sw[data-k]')) {
    const k = b.dataset.k;
    const need = k === 'auto' ? 'configure' : 'control';
    setDisabled(b, !ok(k, need) || (k === 'ledG' && auto));
    b.setAttribute('aria-checked', String(!!x?.[k]));
  }
  $('#lampR').classList.toggle('lit', !!x?.ledR);
  $('#lampG').classList.toggle('lit', !!x?.ledG);
  $('#lampA').classList.toggle('lit', (x?.ledArray ?? 0) > 0);
  for (const b of $$('#songs button')) setDisabled(b, !ok('song'));
  for (const b of $$('[data-mode]')) { setDisabled(b, !can.control || !streamOpen || !current); b.classList.toggle('on', b.dataset.mode === (device?.mode || 'manual')); }
  setDisabled($('#lockOn'), !can.control || !streamOpen || !current);
  setDisabled($('#lockOff'), !can.configure || !streamOpen || !current);
  $('#lockText').textContent = x?.lock ? 'ĐANG KHÓA: bơm dừng, tải do luật bật đã tắt. Chỉ quản trị được mở khóa.' : 'Khóa: dừng bơm, tắt tải do luật bật. Chỉ quản trị được mở khóa.';
  $('#ruleText').textContent = `Bật LED xanh + quạt khi t ≥ ${r.onAt}°C, tắt khi t ≤ ${r.offAt}°C.`;
  $('#modeNote').textContent = auto ? 'Máy chủ đang giữ LED xanh và quạt. Chuyển sang Thủ công để tự điều khiển.' : '';
  $('#fanNote').textContent = auto ? 'Quạt đang do luật tự động quản lý.' : x?.auto ? 'ESP32 đang tự động: LED đỏ/xanh do ESP32 quản lý.' : '';
  const note = $('#ctrlNote');
  if (!can.control) { note.textContent = 'Tài khoản này chỉ có quyền xem. Đăng nhập bằng tài khoản vận hành hoặc quản trị để điều khiển.'; note.hidden = false; }
  else if (!c.ready) { note.textContent = `${c.label}. Điều khiển tạm khóa cho đến khi có dữ liệu mới.`; note.hidden = false; }
  else note.hidden = true;

  if (tab === 'hist') renderEvents(device);
  if (tab === 'me') {
    renderDevs();
    $('#srvInfo').textContent = `Máy chủ: ${location.host} · broker MQTT: ${state.broker ? 'đã kết nối' : 'chưa kết nối'}`;
  }
}

function renderCmds() {
  const list = $('#cmdList');
  const rows = [...cmds.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 12);
  list.replaceChildren();
  if (!rows.length) { const li = document.createElement('li'); li.textContent = 'Chưa có lệnh cho thiết bị này.'; list.append(li); return; }
  for (const row of rows) {
    const li = document.createElement('li');
    const top = document.createElement('div');
    const chip = document.createElement('span');
    const code = document.createElement('code');
    const small = document.createElement('small');
    let body = row.payload;
    try { const o = JSON.parse(row.payload); delete o.cmd_id; body = JSON.stringify(o); } catch {}
    top.className = 'top2';
    chip.className = 'chip ' + row.status;
    chip.textContent = CMD_LABEL[row.status] || row.status;
    code.textContent = body;
    top.append(code, chip);
    const extra = row.status === 'applied' ? `ack sau ${row.latency_ms} ms` : row.status === 'timeout' ? 'chưa xác nhận từ thiết bị' : row.reason || '';
    small.textContent = `${row.user} · ${fmtTime(row.created_at)}${row.sends > 1 ? ` · gửi ${row.sends} lần` : ''}${extra ? ' · ' + extra : ''}`;
    li.append(top, small);
    if (row.status === 'timeout' && me?.can?.control) {
      const b = document.createElement('button');
      b.className = 'btn';
      b.style.marginTop = '8px';
      b.textContent = 'Gửi lại';
      b.onclick = () => resend(row.cmd_id);
      li.append(b);
    }
    list.append(li);
  }
}

function renderEvents(device) {
  const list = $('#evList');
  const events = (device?.events || []).slice(-30).reverse();
  const sig = current + JSON.stringify(events);
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;
  list.replaceChildren();
  if (!events.length) { const li = document.createElement('li'); li.textContent = 'Chưa có sự kiện của thiết bị này.'; list.append(li); return; }
  for (const e of events) {
    const li = document.createElement('li');
    const msg = document.createElement('div');
    const small = document.createElement('small');
    msg.textContent = `[${e.lv || 'I'}] ${e.msg || ''}`;
    if (e.lv === 'E') msg.style.color = '#98302c';
    small.textContent = fmtTime(e.ts);
    li.append(msg, small);
    list.append(li);
  }
}

function renderDevs() {
  const list = $('#devList');
  const names = Object.keys(state.devices).sort();
  const sig = current + JSON.stringify(names.map((n) => [n, state.devices[n].status, state.devices[n].via, state.devices[n].mode]));
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;
  list.replaceChildren();
  if (!names.length) { const li = document.createElement('li'); li.textContent = 'Chưa có thiết bị nào gửi dữ liệu.'; list.append(li); return; }
  for (const n of names) {
    const d = state.devices[n];
    const li = document.createElement('li');
    const name = document.createElement('b');
    const chip = document.createElement('span');
    li.className = 'dev' + (n === current ? ' cur' : '');
    name.textContent = n;
    chip.className = 'chip ' + (d.status === 'online' ? 'ok' : 'bad');
    chip.textContent = `${d.status === 'online' ? 'trực tuyến' : 'ngoại tuyến'} · ${(d.via || 'mqtt').toUpperCase()}`;
    li.append(name, chip);
    li.onclick = () => { current = n; $('#devSel').value = n; onDeviceChanged(); render(); renderDevs(); };
    list.append(li);
  }
}

// ---------- biểu đồ 30 phút ----------
function drawChart() {
  const cv = $('#chart');
  const W = cv.clientWidth;
  const H = cv.clientHeight;
  if (!W || !H) return;
  const dpr = devicePixelRatio || 1;
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const { device, rule } = view();
  const r = { onAt: rule?.onAt ?? 30, offAt: rule?.offAt ?? 28 };
  const now = Date.now();
  const span = 30 * 60e3;
  const hist = (device?.hist || []).filter((q) => q[0] >= now - span);
  const L = 30, R = 30, T = 8, B = 20;
  const pw = W - L - R, ph = H - T - B;
  const temps = hist.map((q) => q[1]).filter((v) => typeof v === 'number');
  let lo = Math.min(r.offAt - 1, ...(temps.length ? temps : [r.offAt]));
  let hi = Math.max(r.onAt + 1, ...(temps.length ? temps : [r.onAt]));
  lo = Math.floor(lo - 1); hi = Math.ceil(hi + 1);
  if (hi - lo < 8) hi = lo + 8;
  const X = (ts) => L + ((ts - (now - span)) / span) * pw;
  const YT = (v) => T + (1 - (v - lo) / (hi - lo)) * ph;
  const YH = (v) => T + (1 - v / 100) * ph;
  g.font = '10px system-ui, sans-serif';
  g.strokeStyle = '#e3ebe6'; g.fillStyle = '#7a8f85'; g.lineWidth = 1;
  g.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = T + (ph * i) / 4;
    g.beginPath(); g.moveTo(L, y); g.lineTo(W - R, y); g.stroke();
    g.fillText(String(Math.round(hi - ((hi - lo) * i) / 4)) + '°', L - 4, y + 3);
  }
  g.textAlign = 'left';
  for (let i = 0; i <= 4; i++) g.fillText(String(100 - i * 25) + '%', W - R + 4, T + (ph * i) / 4 + 3);
  g.textAlign = 'center';
  for (const [m, label] of [[30, '-30 ph'], [20, '-20'], [10, '-10'], [0, 'nay']]) g.fillText(label, X(now - m * 60e3), H - 5);
  // ngưỡng luật
  g.setLineDash([5, 4]); g.lineWidth = 1.2;
  for (const [v, col] of [[r.onAt, '#d9703a'], [r.offAt, '#3a95b8']]) {
    g.strokeStyle = col; g.beginPath(); g.moveTo(L, YT(v)); g.lineTo(W - R, YT(v)); g.stroke();
  }
  g.setLineDash([]);
  if (!hist.length) { g.fillStyle = '#7a8f85'; g.textAlign = 'center'; g.font = '13px system-ui'; g.fillText('Chưa có dữ liệu trong 30 phút gần nhất', W / 2, H / 2); $('#chartMeta').textContent = ''; return; }
  const line = (idx, Y, col) => {
    g.strokeStyle = col; g.lineWidth = 2; g.lineJoin = 'round'; g.beginPath();
    let pen = false;
    for (const q of hist) {
      const v = q[idx];
      if (typeof v !== 'number') { pen = false; continue; }
      if (!pen) { g.moveTo(X(q[0]), Y(v)); pen = true; } else g.lineTo(X(q[0]), Y(v));
    }
    g.stroke();
  };
  line(2, YH, '#2f84b6');
  line(1, YT, '#d1722f');
  const lastQ = hist.at(-1);
  $('#chartMeta').textContent = `${hist.length} điểm · đường nét đứt: ngưỡng bật ${r.onAt}°C / tắt ${r.offAt}°C · mới nhất ${fmtTime(lastQ[0])}`;
}
addEventListener('resize', () => { if (tab === 'hist') drawChart(); });

// ---------- cài đặt app, thông báo ----------
function setupApp() {
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  $('#secureNote').textContent = !isSecureContext
    ? 'Đang mở qua HTTP trong mạng nội bộ nên chưa cài được như app và chưa có thông báo. Chạy máy chủ với HTTPS_PORT hoặc mở bằng localhost để có đủ tính năng.'
    : standalone ? 'Đang chạy như ứng dụng đã cài.' : 'Có thể cài lên màn hình chính để mở nhanh như app.';
  $('#iosHint').hidden = !(/iphone|ipad|ipod/i.test(navigator.userAgent) && !standalone);
  $('#btnNotify').hidden = !('Notification' in window && isSecureContext && Notification.permission !== 'granted');
}
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; $('#btnInstall').hidden = false; });
addEventListener('appinstalled', () => { installEvent = null; $('#btnInstall').hidden = true; toast('Đã cài ứng dụng.'); });
$('#btnInstall').onclick = async () => { if (!installEvent) return; installEvent.prompt(); await installEvent.userChoice.catch(() => {}); installEvent = null; $('#btnInstall').hidden = true; };
if (window.GhsAndroid?.changeServer) { $('#btnServer').hidden = false; $('#btnServer').onclick = () => window.GhsAndroid.changeServer(); }
$('#btnNotify').onclick = async () => {
  const res = await Notification.requestPermission();
  toast(res === 'granted' ? 'Đã bật thông báo cảnh báo khi app chạy nền.' : 'Thông báo chưa được cho phép.', res !== 'granted');
  setupApp();
};

// ---------- khởi động ----------
async function boot() {
  let who;
  try {
    const r = await fetch('/api/me');
    if (r.status === 401) { showLogin(); return; }
    who = await r.json();
  } catch {
    showLogin('Không kết nối được máy chủ.');
    return;
  }
  me = who;
  const roleName = { viewer: 'chỉ xem', operator: 'vận hành', admin: 'quản trị' }[me.role] || me.role;
  $('#meUser').textContent = `${me.user} · ${roleName}`;
  const ACT = { view: 'xem', control: 'điều khiển', configure: 'cấu hình', audit: 'audit' };
  const yes = Object.keys(ACT).filter((a) => me.can[a]).map((a) => ACT[a]);
  $('#mePerm').textContent = `Quyền: ${yes.join(', ')}.`;
  $('#login').hidden = true;
  $('#app').hidden = false;
  setupApp();
  startTwin();
  connect();
  render();
}

if ('serviceWorker' in navigator && isSecureContext) {
  navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' }).catch((e) => console.warn('SW', e));
}
setInterval(() => { if (me) render(); }, 1000);
setInterval(() => { if (me && tab === 'hist') drawChart(); }, 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && me && !streamOpen) connect(); });
boot();

import { applyMessage, connectionState, controlAllowed, validNumber } from './ui-state.js';

const $ = (s) => document.querySelector(s);
let state = { broker: false, devices: {} };
let streamOpen = false;
let current = new URLSearchParams(location.search).get('dev');
let pending = 0;
let stopPending = false;
let selectionVersion = 0;
try { current ||= localStorage.getItem('dev'); } catch {}

const listeners = new Set();
const rawMessages = [];
const usbRawLines = [];
let me = null;
let lastSentId = null;
let ruleLog = [];
const cmds = new Map();

const CMD_LABEL = { pending: 'Đang chờ', applied: 'Đã xác nhận', rejected: 'Bị từ chối', timeout: 'Quá hạn', duplicate: 'Trùng' };
const RULE_LABEL = { on: 'BẬT', off: 'TẮT', renew: 'gia hạn', hold: 'giữ', skip: 'không quyết định', mode: 'đổi chế độ' };
const fields = ['th', 'duty', 'lim', 'cd'];
const dirty = new Set();
const SONG_NAMES = ['Happy Birthday', 'Twinkle Twinkle', 'Jingle Bells', 'Bíp'];
const PUMP_NAMES = { DUNG: 'Đã dừng', CHAY: 'Đang chạy', LOI: 'Có lỗi' };
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('vi-VN');
const display = (v) => (v === null || v === undefined || v === '' ? '--' : String(v));

export function readView() {
  const device = state.devices[current];
  return { current, device, tele: device?.tele, connection: connectionState(state, device, streamOpen), pending, rule: state.rule };
}

export function subscribeView(fn) {
  listeners.add(fn);
  fn(readView());
  return () => listeners.delete(fn);
}

let feedbackTimer = null;
function feedback(text, error = false) {
  $('#sent').textContent = text;
  $('#sent').classList.toggle('error', error);
  // Thông báo nổi tự ẩn: kết quả bình thường 6 s, lỗi 10 s.
  clearTimeout(feedbackTimer);
  if (text) feedbackTimer = setTimeout(() => { $('#sent').textContent = ''; }, error ? 10000 : 6000);
}

function reportCmd(r) {
  if (r.status === 'applied') feedback(`${current} đã xác nhận sau ${r.latency_ms} ms.${r.reason ? ' ' + r.reason : ''}`);
  else if (r.status === 'rejected') feedback(`${current} từ chối lệnh: ${r.reason || 'không rõ'}.`, true);
  else if (r.status === 'duplicate') feedback(`${current} báo lệnh trùng, không chạy lại.`);
  else if (r.status === 'timeout') feedback(`Quá hạn: chưa nhận xác nhận từ ${current}.`, true);
}

function pill(id, text, ok) {
  $(id).textContent = text;
  $(id).className = 'pill' + (ok === true ? ' ok' : ok === false ? ' bad' : '');
}

function selectedChanged() {
  selectionVersion++;
  dirty.clear();
  fields.forEach((id) => { $('#' + id).value = ''; });
  feedback('');
  $('#cmd').value = '{"ledArray":2}';
  try { if (current) localStorage.setItem('dev', current); } catch {}
  renderRaw();
  loadHistory();
}

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (r.status === 401) {
    location.href = '/login.html?next=' + encodeURIComponent(location.pathname);
    throw new Error('chưa đăng nhập');
  }
  return { status: r.status, ok: r.ok, body: await r.json().catch(() => ({})) };
}

async function loadHistory() {
  const dev = current;
  cmds.clear();
  ruleLog = [];
  renderCmds();
  renderRuleLog();
  if (!dev) return;
  const [c, r] = await Promise.all([
    api('/api/commands/' + encodeURIComponent(dev)),
    api('/api/rules/' + encodeURIComponent(dev)),
  ]);
  if (dev !== current) return;
  for (const row of (c.body.commands || []).reverse()) cmds.set(row.cmd_id, row);
  ruleLog = r.body.log || [];
  renderCmds();
  renderRuleLog();
}

const cmdText = (row) => {
  try {
    const o = JSON.parse(row.payload);
    delete o.cmd_id;
    return JSON.stringify(o);
  } catch { return row.payload; }
};

function renderCmds() {
  const list = $('#cmds');
  list.replaceChildren();
  const rows = [...cmds.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 12);
  if (!rows.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Chưa có lệnh cho thiết bị này.';
    list.append(li);
    return;
  }
  for (const row of rows) {
    const li = document.createElement('li');
    const chip = document.createElement('span');
    const text = document.createElement('span');
    chip.className = 'chip ' + row.status;
    chip.textContent = CMD_LABEL[row.status] || row.status;
    const extra = row.status === 'applied'
      ? `ack sau ${row.latency_ms} ms`
      : row.status === 'timeout'
        ? 'chưa xác nhận từ thiết bị'
        : row.reason || '';
    text.append(`${cmdText(row)} · ${row.user} · ${fmtTime(row.created_at)}${row.sends > 1 ? ` · gửi ${row.sends} lần` : ''}`);
    if (extra) {
      const small = document.createElement('div');
      small.className = 'hint';
      small.textContent = extra;
      text.append(small);
    }
    const code = document.createElement('code');
    code.textContent = row.cmd_id;
    text.append(code);
    li.append(chip, text);
    if (row.status === 'timeout' && me?.can.control) {
      const b = document.createElement('button');
      b.textContent = 'Gửi lại';
      b.onclick = () => resend(row.cmd_id);
      li.append(b);
    } else {
      li.append(document.createElement('span'));
    }
    list.append(li);
  }
}

function renderRuleLog() {
  const list = $('#ruleLog');
  list.replaceChildren();
  if (!ruleLog.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Chưa có quyết định nào.';
    list.append(li);
    return;
  }
  for (const l of ruleLog.slice(0, 20)) {
    const li = document.createElement('li');
    const time = document.createElement('time');
    const text = document.createElement('span');
    li.className = l.decision === 'skip' ? 'lvW' : '';
    time.textContent = fmtTime(l.at);
    text.textContent = `[${RULE_LABEL[l.decision] || l.decision}] ${l.t != null ? `t=${l.t} °C${l.test ? ' (thử)' : ''} · ` : ''}${l.reason}`;
    li.append(time, text);
    list.append(li);
  }
}

async function resend(id) {
  const r = await api('/api/cmd/' + encodeURIComponent(current), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resend: id }),
  });
  if (r.ok) {
    cmds.set(id, r.body.cmd);
    lastSentId = id;
    renderCmds();
    feedback(`Đã gửi lại ${id}, chờ xác nhận…`);
  } else {
    feedback(`Không gửi lại được: ${r.body.err || r.status}`, true);
  }
}

async function setMode(mode) {
  const r = await api('/api/mode/' + encodeURIComponent(current), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  feedback(r.ok ? `Đã chuyển luật server sang ${mode === 'auto' ? 'TỰ ĐỘNG' : 'THỦ CÔNG'}.` : `Lỗi đổi chế độ: ${r.body.err || r.status}`, !r.ok);
}

function renderDevices() {
  const previous = current;
  const names = Object.keys(state.devices).sort();
  if (!names.includes(current)) {
    current = names.find((n) => state.devices[n].status === 'online') || names[0] || null;
  }
  const select = $('#dev');
  if (JSON.stringify(names) !== select.dataset.names) {
    select.replaceChildren(...names.map((name) => new Option(name, name)));
    if (!names.length) select.add(new Option('Chưa có thiết bị', ''));
    select.dataset.names = JSON.stringify(names);
  }
  select.value = current || '';
  select.disabled = !names.length;
  if (current !== previous) selectedChanged();
}

function renderEvents(device) {
  const events = device?.events || [];
  const list = $('#events');
  $('#eventCount').textContent = `${events.length} sự kiện`;
  const signature = current + ':' + JSON.stringify(events.slice(-30));
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.replaceChildren();
  if (!events.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Chưa có sự kiện của thiết bị này.';
    list.append(li);
    return;
  }
  for (const e of events.slice(-30).reverse()) {
    const li = document.createElement('li');
    const time = document.createElement('time');
    const text = document.createElement('span');
    li.className = ['E', 'W'].includes(e.lv) ? 'lv' + e.lv : '';
    time.textContent = fmtTime(e.ts);
    text.textContent = `[${e.lv || 'I'}] ${e.msg || ''}`;
    li.append(time, text);
    list.append(li);
  }
}

function renderUsbRaw() {
  const list = $('#usbRaw');
  if (!list) return;
  list.replaceChildren();
  const rows = usbRawLines.slice(-40).reverse();
  if (!rows.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Chưa có dữ liệu Serial.';
    list.append(li);
    return;
  }
  for (const r of rows) {
    const li = document.createElement('li');
    li.className = r.dir === 'err' ? 'lvE' : r.dir === 'tx' ? 'lvW' : '';
    li.textContent = `${fmtTime(r.ts)} [${r.dir.toUpperCase()}] ${r.line}`;
    list.append(li);
  }
}

async function refreshUsbPorts() {
  try {
    const r = await api('/api/usb/ports');
    if (!r.ok) return;
    const sel = $('#usbPort');
    const prev = sel.value;
    const ports = r.body.ports || [];
    sel.replaceChildren();
    if (!ports.length) {
      sel.add(new Option('Chưa thấy cổng COM', ''));
    } else {
      for (const p of ports) sel.add(new Option(p, p));
      if (ports.includes(prev)) sel.value = prev;
    }
    if (r.body.usb) { state.usb = r.body.usb; renderUsbStatus(); }
  } catch {}
}

function renderUsbStatus() {
  const u = state.usb || {};
  const canCtl = !!me?.can?.control;
  const canCfg = !!me?.can?.configure;
  if ($('#usbPill')) pill('#usbPill', u.connected ? `USB: ${u.port} (${u.baud})` : u.connecting ? `USB: đang mở ${u.port}…` : 'USB: chưa kết nối', u.connected ? true : u.error ? false : null);
  if ($('#usbConn')) $('#usbConn').disabled = !canCtl || u.connected || u.connecting;
  if ($('#usbDisc')) $('#usbDisc').disabled = !canCtl || (!u.connected && !u.connecting);
  if ($('#usbRawInput')) $('#usbRawInput').disabled = !canCfg || !u.connected;
  if ($('#usbRawSend')) $('#usbRawSend').disabled = !canCfg || !u.connected;
  if ($('#usbMsg')) $('#usbMsg').textContent = u.error
    ? `Lỗi USB: ${u.error}`
    : u.connected
      ? `Đang kết nối ${u.port} (${u.dev}) · RX ${u.rxCount} / TX ${u.txCount}`
      : 'Cắm dây USB vào máy tính rồi bấm Quét cổng.';
}

function renderHttpStatus() {
  const h = state.http || {};
  const canCtl = !!me?.can?.control;
  if ($('#httpPill')) pill('#httpPill', h.connected ? `HTTP: ${h.url}` : h.connecting ? `HTTP: đang nối…` : 'WiFi HTTP: chưa nối', h.connected ? true : h.error ? false : null);
  if ($('#httpConn')) $('#httpConn').disabled = !canCtl || h.connected || h.connecting;
  if ($('#httpDisc')) $('#httpDisc').disabled = !canCtl || (!h.connected && !h.connecting);
  if ($('#httpMsg')) $('#httpMsg').textContent = h.error
    ? `Lỗi HTTP: ${h.error}`
    : h.connected
      ? `Đang kết nối ${h.url} (${h.dev}) · RX ${h.rxCount} / TX ${h.txCount}`
      : 'Kết nối WiFi vào ESP32 (AP 192.168.4.1 hoặc IP LAN) rồi bấm Kết nối.';
}

function renderRaw() {
  const list = $('#raw');
  list.replaceChildren();
  const messages = rawMessages.filter((m) => m.dev === current).slice(-40).reverse();
  if (!messages.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Chưa có bản tin trong phiên xem này.';
    list.append(li);
    return;
  }
  for (const m of messages) {
    const li = document.createElement('li');
    li.textContent = `${m.ts ? fmtTime(m.ts) : '--:--:--'} ${m.kind} ${typeof m.data === 'string' ? m.data : JSON.stringify(m.data)}`;
    list.append(li);
  }
}

const SENSOR_ERR = { 1: 'Uno không phản hồi qua I2C', 2: 'DHT11 đọc lỗi (kiểm tra dây/nguồn cảm biến)', 3: 'số đo ngoài dải DHT11 (0–50 °C, 0–100 %)' };
const T_MIN = 15;
const T_MAX = 40;
const pct = (v, lo, hi) => Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100));

// Phần trực quan: thang đo nhiệt/ẩm, thanh tiến trình bơm/quạt, đèn báo, khu vực "Cần chú ý".
function renderVisuals(x, c, p, fanDuty) {
  const offAt = state.rule?.offAt ?? 28;
  const onAt = state.rule?.onAt ?? 30;
  const live = !!x && c.ready;
  const hasT = typeof x?.t === 'number' && Number.isFinite(x.t);
  const hasH = typeof x?.h === 'number' && Number.isFinite(x.h);

  $('#zCool').style.width = pct(offAt, T_MIN, T_MAX) + '%';
  $('#zMid').style.width = (pct(onAt, T_MIN, T_MAX) - pct(offAt, T_MIN, T_MAX)) + '%';
  $('#zHot').style.width = (100 - pct(onAt, T_MIN, T_MAX)) + '%';
  $('#tScaleOff').textContent = offAt + '°';
  $('#tScaleOn').textContent = onAt + '°';
  const mark = $('#tMark');
  mark.style.opacity = hasT ? '1' : '0';
  if (hasT) mark.style.left = pct(x.t, T_MIN, T_MAX) + '%';

  let tState = 'none';
  let verdict = 'Chờ cảm biến';
  if (x?.code) { tState = 'bad'; verdict = 'Cảm biến lỗi'; }
  else if (hasT) {
    if (x.t >= onAt) { tState = 'hot'; verdict = `Nóng (≥ ${onAt}°C)`; }
    else if (x.t <= offAt) { tState = 'cool'; verdict = `Mát (≤ ${offAt}°C)`; }
    else { tState = 'mid'; verdict = 'Vùng trễ (giữ nguyên)'; }
    if (!live) { tState = 'warn'; verdict = 'Số liệu cũ'; }
  }
  $('#mTemp').dataset.state = tState;
  $('#tVerdict').textContent = verdict;

  $('#hFill').style.width = hasH ? pct(x.h, 0, 100) + '%' : '0%';
  $('#mHum').dataset.state = !hasH ? 'none' : live ? 'ok' : 'warn';

  const run = p.st === 'CHAY';
  const bar = $('#pBar');
  const wrap = bar.parentElement;
  wrap.className = 'progress' + (p.st === 'LOI' ? ' bad' : !run && p.cool > 0 ? ' cool' : '');
  bar.style.width = run && p.hold ? '100%'
    : run && p.lim ? pct(p.el, 0, p.lim) + '%'
    : p.st === 'LOI' ? '100%'
    : p.cool > 0 && p.cd ? pct(p.cd - p.cool, 0, p.cd) + '%' : '0%';
  $('#mPump').dataset.state = !x ? 'none' : p.st === 'LOI' ? 'bad' : run ? 'run' : p.cool > 0 ? 'warn' : 'ok';

  $('#fBar').style.width = fanDuty + '%';
  $('#mFan').dataset.state = !x ? 'none' : fanDuty > 0 ? 'run' : 'ok';

  $('#lampR').classList.toggle('lit', !!x?.ledR);
  $('#lampG').classList.toggle('lit', !!x?.ledG);
  $('#lampA').classList.toggle('lit', (x?.ledArray ?? 0) > 0);

  const items = [];
  const add = (level, text) => items.push({ level, text });
  if (x) {
    if (x.code) add('bad', `Cảm biến lỗi E${x.code}: ${SENSOR_ERR[x.code] || 'không đọc được số đo'}. Bơm bị chặn cho đến khi đọc lại được.`);
    if (p.st === 'LOI') add('bad', `Máy bơm đang ở trạng thái LỖI${p.msg ? ': ' + p.msg : ''}.`);
    if (x.lock) add('warn', 'Khóa an toàn đang bật: bơm dừng, mọi lệnh tự động bị từ chối. Chỉ quản trị được mở khóa.');
    if (x.buf?.n > 0) add('warn', `Thiết bị đang đệm ${x.buf.n}/${x.buf.max} bản ghi do mất kết nối; sẽ gửi bù khi có mạng${x.buf.drop ? ` (đã bỏ ${x.buf.drop} bản ghi cũ vì đầy)` : ''}.`);
    if (x.src === 'test' || x.src === 'sim_fault') add('warn', 'Thiết bị đang phát DỮ LIỆU THỬ / giả lỗi, không phải số đo thực của cảm biến.');
    if (hasT && x.t >= onAt && (current && (state.devices[current]?.mode || 'manual') !== 'auto') && !x.ledG) {
      add('info', `Nhiệt độ ${x.t}°C đã vượt ${onAt}°C nhưng luật tự động đang ở chế độ thủ công, quạt không tự bật.`);
    }
  }
  const box = $('#alerts');
  const signature = JSON.stringify(items);
  if (box.dataset.signature !== signature) {
    box.dataset.signature = signature;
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
  }
  box.hidden = !items.length;
}

function render() {
  const { device: d, tele: x, connection: c } = readView();
  const p = x?.pump || {};
  $('#connection').className = 'connection ' + c.tone;
  $('#connectionTitle').textContent = c.label;
  $('#connectionDetail').textContent = c.detail;
  pill('#broker', !streamOpen ? 'Ứng dụng: mất kết nối' : state.broker ? 'MQTT: đã kết nối' : 'MQTT: mất kết nối', streamOpen && state.broker);
  pill('#online', 'ESP32: ' + (d?.status === 'online' ? 'trực tuyến' : d?.status === 'offline' ? 'ngoại tuyến' : 'đang chờ'), d?.status === 'online' ? true : d?.status === 'offline' ? false : null);
  renderUsbStatus();
  renderHttpStatus();

  $('#t').textContent = display(x?.t);
  $('#h').textContent = display(x?.h);
  $('#sensorState').textContent = !x ? 'Chờ cảm biến DHT11' : x.code ? `Lỗi cảm biến E${x.code}` : !c.ready ? 'Giá trị nhận lần cuối' : 'DHT11 hoạt động tốt';
  $('#freshness').textContent = !c.at ? 'Chưa có dữ liệu' : c.age < 60000 ? `${Math.floor(c.age / 1000)} giây trước` : `${Math.floor(c.age / 60000)} phút trước`;

  const rainPct = typeof x?.rain === 'number' ? x.rain : null;
  $('#rainState').textContent = rainPct === null ? 'chưa có số liệu' : rainPct >= 30 ? `ĐANG MƯA (${Math.round(rainPct)}% ướt)` : `trời khô (${Math.round(rainPct)}% ướt)`;

  $('#pumpMetric').textContent = PUMP_NAMES[p.st] || '--';
  $('#pumpMetricInfo').textContent = !x ? 'Chờ trạng thái' : p.st === 'CHAY' ? (p.hold ? `PWM ${display(p.out)}% · chạy liên tục ${p.el} giây` : `PWM ${display(p.out)}% · chạy ${p.el}/${p.lim} giây`) : p.st === 'LOI' ? 'Bơm bị khóa do lỗi' : p.cool > 0 ? `Đang nghỉ bảo vệ, còn ${p.cool} giây` : `Sẵn sàng · chạy ${p.lim ?? 15} giây hoặc chạy liên tục`;

  const fanDuty = x?.fanDuty ?? 0;
  $('#fanMetric').textContent = !x ? '--' : fanDuty > 0 ? `${fanDuty}%` : 'Đang tắt';
  $('#fanMetricInfo').textContent = !x ? 'Chờ trạng thái' : x.fan?.by === 'auto' && fanDuty > 0 ? `Luật tự động giữ · còn ${x.fan.lease} giây` : fanDuty > 0 ? 'Chạy thủ công' : 'Motor 2 · PWM';
  renderVisuals(x, c, p, fanDuty);

  $('#pst').textContent = PUMP_NAMES[p.st] || 'Chưa có dữ liệu';
  $('#pst').className = 'st ' + (p.st || '');
  $('#pStart').textContent = `Chạy ${p.lim ?? 15} giây`;
  $('#pinfo').textContent = p.st === 'CHAY' ? (p.hold ? `${display(p.el)} giây · liên tục` : `${display(p.el)} / ${display(p.lim)} giây`) : p.cool > 0 ? `Nghỉ ${p.cool}s` : '';
  $('#pmsg').textContent = p.msg || (x ? 'Thiết bị chưa báo trạng thái bơm.' : 'Chờ dữ liệu từ thiết bị.');
  $('#pumpHint').textContent = !c.ready
    ? 'Đã khóa điều khiển: cần kết nối trực tuyến.'
    : p.st === 'LOI' ? 'Bơm đang LỖI. Kiểm tra thông báo.'
    : p.cool > 0 ? 'Đang trong thời gian nghỉ bảo vệ bơm.'
    : p.st === 'CHAY' ? (p.hold ? 'Bơm chạy liên tục, bấm Dừng bơm để tắt.' : 'Bơm đang chạy.')
    : x?.code ? 'Cần khắc phục lỗi cảm biến trước khi bơm.' : 'Chạy theo giờ tự dừng; chạy liên tục chỉ quản trị dùng được.';

  $('#autoHint').textContent = x?.auto ? 'Tự động ESP32 ĐANG BẬT: LED đỏ/xanh do ESP32 quản lý' : 'LED đỏ · LED xanh · Dải LED chiếu sáng';

  for (const b of document.querySelectorAll('[data-k]')) {
    const on = !!x?.[b.dataset.k];
    b.classList.toggle('on', on);
    b.textContent = !x ? '--' : on ? 'Đang bật' : 'Đang tắt';
    b.setAttribute('aria-pressed', String(on));
  }
  for (const b of document.querySelectorAll('[data-arr], [data-song], [data-fan]')) {
    const on = x && (
      b.dataset.arr !== undefined ? +b.dataset.arr === x.ledArray
      : b.dataset.song !== undefined ? +b.dataset.song === x.song
      : +b.dataset.fan === (x.fanDuty ?? 0)
    );
    b.classList.toggle('on', !!on);
    b.setAttribute('aria-pressed', String(!!on));
  }
  if (document.activeElement !== dutySlider && pending === 0) {
    dutySlider.value = p.duty ?? 60;
    $('#dutyVal').textContent = x && p.duty != null ? p.duty + '%' : '--%';
  }
  for (const [id, value] of [['th', x?.th], ['duty', p.duty], ['lim', p.lim], ['cd', p.cd]]) {
    if (!x || (!dirty.has(id) && document.activeElement !== $('#' + id))) $('#' + id).value = value ?? '';
  }

  const cal = x?.cal || { t: 0, h: 0 };
  const rawT = x?.t != null ? x.t - cal.t : null;
  const rawH = x?.h != null ? x.h - cal.h : null;
  $('#calRaw').textContent = rawT == null ? '--' : `${rawT.toFixed(1)} °C · ${rawH == null ? '--' : Math.round(rawH)} %`;
  $('#calShown').textContent = x?.t == null ? '--' : `${x.t.toFixed(1)} °C · ${x.h == null ? '--' : Math.round(x.h)} %`;
  $('#calOff').textContent = x ? `${cal.t > 0 ? '+' : ''}${(+cal.t).toFixed(1)} °C · ${cal.h > 0 ? '+' : ''}${(+cal.h).toFixed(1)} %` : '--';
  $('#calBadge').textContent = !x ? '--' : x.cal ? (cal.t || cal.h ? 'ĐÃ BÙ' : 'CHƯA BÙ') : 'FIRMWARE CŨ';
  $('#calBadge').classList.toggle('on', !!(cal.t || cal.h));

  const mode = d?.mode || 'manual';
  const usbUp = !!(state.usb?.connected && d?.via === 'usb');
  const httpUp = !!(state.http?.connected && d?.via === 'http');
  const online = streamOpen && d?.status === 'online' && (state.broker || usbUp || httpUp);
  $('#modeBadge').textContent = mode === 'auto' ? 'TỰ ĐỘNG' : 'THỦ CÔNG';
  $('#modeManual').classList.toggle('on', mode === 'manual');
  $('#modeAuto').classList.toggle('on', mode === 'auto');

  const R = state.rule;
  $('#ruleInfo').textContent = R
    ? `Bật LED xanh & Quạt (80%) khi t ≥ ${R.onAt}°C, tắt khi t ≤ ${R.offAt}°C`
    : 'Luật thông gió chạy trên server';
  $('#fanInfo').textContent = !x
    ? 'Khi Tự động bật: ≥ 30°C bật LED xanh + Quạt, ≤ 28°C tắt.'
    : `LED xanh ${x.ledG ? 'BẬT' : 'tắt'} · Quạt ${fanDuty}%${x.fan?.by === 'auto' ? ` (auto, lease ${x.fan.lease}s)` : ''}${x.src === 'test' ? ' · DỮ LIỆU THỬ' : ''}`;
  $('#lockInfo').textContent = x?.lock
    ? 'ĐANG KHÓA AN TOÀN: bơm dừng, tải tự động tắt. Chỉ admin được mở khóa.'
    : 'Khóa: dừng bơm, tắt tải do luật bật. Chỉ quản trị được mở khóa.';
  $('#lockOn').classList.toggle('on', !!x?.lock);

  for (const el of document.querySelectorAll('[data-control]')) {
    const k = el.dataset.control;
    if (k === 'usb' || k === 'http') continue;
    const perm = el.dataset.perm === 'configure' ? 'configure' : 'control';
    const allowedRole = !!me?.can[perm];
    let ok;
    if (k === 'mode') ok = streamOpen && !!d;
    else if (k === 'lockOn') ok = online && !x?.lock;
    else if (k === 'lockOff') ok = online && !!x?.lock;
    else ok = controlAllowed(c, x, k, pending > 0) && !(k === 'stopPump' && stopPending) && !((k === 'ledG' || k === 'fanDuty') && mode === 'auto');
    el.disabled = !ok || !allowedRole;
  }

  $('#meta').textContent = !x
    ? 'Chưa nhận được telemetry'
    : `Cập nhật ${fmtTime(c.at)} · RSSI ${display(x.rssi)} dBm · boot #${display(x.boot)} · seq ${display(x.seq)}${x.buf ? ` · đệm ${x.buf.n}/${x.buf.max}, bỏ ${x.buf.drop}` : ''}`;
  $('#viewState').textContent = c.ready ? 'Đang hiển thị dữ liệu trực tiếp từ nhà kính' : c.label;

  for (const [id, kind] of [['csvT', 'telemetry'], ['csvE', 'events']]) {
    const a = $('#' + id);
    a.setAttribute('aria-disabled', String(!current));
    if (current) a.href = `/api/csv/${encodeURIComponent(current)}/${kind}`;
    else a.removeAttribute('href');
  }

  renderEvents(d);
  drawChart(d?.hist || []);
  for (const fn of listeners) fn(readView());
}

async function send(cmd, kind = '', resetFields = []) {
  const view = readView();
  if (!['lockOn', 'lockOff'].includes(kind) && (!controlAllowed(view.connection, view.tele, kind, pending > 0) || (kind === 'stopPump' && stopPending))) {
    feedback('Không thể gửi lệnh ở trạng thái hiện tại.', true);
    return;
  }
  const target = current;
  const version = selectionVersion;
  pending++;
  if (kind === 'stopPump') stopPending = true;
  feedback(`Đang gửi lệnh tới ${target}…`);
  render();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch('/api/cmd/' + encodeURIComponent(target), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd),
      signal: controller.signal,
    });
    if (response.status === 401) { location.href = '/login.html?next=' + encodeURIComponent(location.pathname); return; }
    const result = await response.json();
    if (target !== current || version !== selectionVersion) return;
    if (!response.ok || !result.ok) throw new Error(result.err || `HTTP ${response.status}`);
    resetFields.forEach((id) => dirty.delete(id));
    // Ack có thể về trước phản hồi HTTP: không ghi đè trạng thái mới hơn bằng bản 'pending' cũ.
    if (!cmds.has(result.cmd.cmd_id)) cmds.set(result.cmd.cmd_id, result.cmd);
    lastSentId = result.cmd.cmd_id;
    renderCmds();
    const sentRow = cmds.get(lastSentId);
    if (sentRow.status === 'pending') feedback(`Đã gửi ${lastSentId}, chờ ${target} xác nhận…`);
    else reportCmd(sentRow);
  } catch (error) {
    if (target === current && version === selectionVersion) {
      feedback(`Lỗi gửi lệnh: ${error.message}`, true);
    }
  } finally {
    clearTimeout(timeout);
    pending--;
    if (kind === 'stopPump') stopPending = false;
    render();
  }
}

function numbersValid(specs) {
  for (const [id, min, max, integer] of specs) {
    if (!validNumber($('#' + id).value, min, max, integer)) {
      feedback(`Giá trị ${id} phải ${integer ? 'là số nguyên ' : ''}từ ${min} đến ${max}.`, true);
      $('#' + id).focus();
      return false;
    }
  }
  return true;
}

function drawChart(hist) {
  const c = $('#chart');
  const dpr = devicePixelRatio || 1;
  const W = c.clientWidth;
  const H = c.clientHeight;
  if (!W || !H) return;
  c.width = W * dpr;
  c.height = H * dpr;
  const g = c.getContext('2d');
  g.scale(dpr, dpr);
  const css = getComputedStyle(document.documentElement);
  const col = (n) => css.getPropertyValue(n).trim();
  const now = Date.now();
  const span = 1800000;
  const pts = hist.filter((p) => p[0] >= now - span);
  const L = 32, R = W - 34, T = 14, B = H - 24;
  g.font = '10px system-ui';
  g.fillStyle = col('--mut');
  g.strokeStyle = col('--line');
  g.lineWidth = 1;
  const values = pts.map((p) => p[1]).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const tMin = Math.floor(Math.min(...values, 20) - 1);
  const tMax = Math.ceil(Math.max(...values, 35) + 1);
  for (let i = 0; i <= 4; i++) {
    const y = T + (B - T) * i / 4;
    g.beginPath(); g.moveTo(L, y); g.lineTo(R, y); g.stroke();
    g.textAlign = 'right'; g.fillText((tMax - (tMax - tMin) * i / 4).toFixed(0) + '°', L - 5, y + 4);
    g.textAlign = 'left'; g.fillText((100 - 25 * i) + '%', R + 5, y + 4);
  }
  g.textAlign = 'center';
  for (let m = 30; m >= 0; m -= 10) g.fillText(m ? `-${m} ph` : 'Hiện tại', L + (R - L) * (1 - m / 30), H - 4);
  if (!pts.length) { g.fillText('Chưa có dữ liệu trong 30 phút qua', (L + R) / 2, (T + B) / 2); return; }
  const X = (ts) => L + (R - L) * (ts - (now - span)) / span;
  function line(idx, color, Y) {
    g.strokeStyle = color;
    g.lineWidth = 2;
    g.beginPath();
    let previous = null;
    for (const p of pts) {
      if (typeof p[idx] !== 'number' || !Number.isFinite(p[idx])) { previous = null; continue; }
      if (previous && p[0] - previous[0] < 15000) g.lineTo(X(p[0]), Y(p[idx]));
      else g.moveTo(X(p[0]), Y(p[idx]));
      previous = p;
    }
    g.stroke();
  }
  line(1, col('--t'), (v) => B - (B - T) * (v - tMin) / (tMax - tMin));
  line(2, col('--h'), (v) => B - (B - T) * v / 100);
}

function onExtra(m) {
  if (m.kind === 'snapshot') {
    if (Array.isArray(m.usbLogs)) { usbRawLines.splice(0, usbRawLines.length, ...m.usbLogs); renderUsbRaw(); }
  }
  if (m.kind === 'usb') { state.usb = m.data; renderUsbStatus(); }
  if (m.kind === 'http') { state.http = m.data; renderHttpStatus(); }
  if (m.kind === 'usb_raw') { usbRawLines.push(m.data); if (usbRawLines.length > 150) usbRawLines.shift(); renderUsbRaw(); }
  if (m.kind === 'mode' && state.devices[m.dev]) state.devices[m.dev].mode = m.data.mode;
  if (m.kind === 'rule' && m.dev === current) { ruleLog.unshift(m.data); renderRuleLog(); }
  if (m.kind === 'cmd' && m.dev === current) {
    cmds.set(m.data.cmd_id, m.data);
    renderCmds();
    if (m.data.cmd_id === lastSentId) reportCmd(m.data);
  }
}

$('#modeManual').onclick = () => setMode('manual');
$('#modeAuto').onclick = () => setMode('auto');
$('#lockOn').onclick = () => send({ lock: 1 }, 'lockOn');
$('#lockOff').onclick = () => { if (confirm('Mở khóa an toàn?')) send({ lock: 0 }, 'lockOff'); };
$('#logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/login.html'; };
$('#dev').addEventListener('change', () => { current = $('#dev').value; selectedChanged(); render(); });
fields.forEach((id) => $('#' + id).addEventListener('input', () => dirty.add(id)));

for (const b of document.querySelectorAll('[data-k]')) {
  b.onclick = () => send({ [b.dataset.k]: readView().tele?.[b.dataset.k] ? 0 : 1 }, b.dataset.k);
}
for (const b of document.querySelectorAll('[data-arr]')) {
  b.onclick = () => send({ ledArray: +b.dataset.arr });
}
for (const b of document.querySelectorAll('[data-fan]')) {
  b.onclick = () => send({ fanDuty: +b.dataset.fan }, 'fanDuty');
}
$('#pStart').onclick = () => send({ cmd: 'start' }, 'start');
const dutySlider = $('#dutySlider');
dutySlider.oninput = () => { $('#dutyVal').textContent = dutySlider.value + '%'; };
dutySlider.onchange = () => send({ duty: +dutySlider.value }, 'duty');
$('#pStartHold').onclick = () => {
  if (confirm('Bơm sẽ chạy liên tục đến khi bạn bấm Dừng bơm. Để an toàn, thiết bị tự dừng sau 10 phút hoặc khi mất liên lạc quá 60 giây. Tiếp tục?')) send({ cmd: 'start_hold' }, 'startHold');
};
$('#pStop').onclick = () => send({ cmd: 'stop' }, 'stopPump');
$('#calApply').onclick = () => {
  const x = readView().tele;
  if (!x || x.t == null) { feedback('Chưa có số đo để đối chiếu.', true); return; }
  const cmd = {};
  const cal = x.cal || { t: 0, h: 0 };
  const refT = $('#calRefT').value.trim(), refH = $('#calRefH').value.trim();
  if (refT !== '') {
    if (!validNumber(refT, 0, 50, false)) { feedback('Nhiệt kế chuẩn phải từ 0 đến 50 °C.', true); return; }
    cmd.calT = Math.round((+refT - (x.t - cal.t)) * 10) / 10;
  }
  if (refH !== '') {
    if (x.h == null || !validNumber(refH, 0, 100, false)) { feedback('Ẩm kế chuẩn phải từ 0 đến 100 % và cảm biến phải có số đo độ ẩm.', true); return; }
    cmd.calH = Math.round((+refH - (x.h - cal.h)) * 10) / 10;
  }
  if (!Object.keys(cmd).length) { feedback('Nhập số đọc của nhiệt kế và/hoặc ẩm kế chuẩn.', true); return; }
  if ((cmd.calT != null && Math.abs(cmd.calT) > 10) || (cmd.calH != null && Math.abs(cmd.calH) > 30)) {
    feedback('Độ lệch quá lớn (quá ±10 °C hoặc ±30 %): kiểm tra lại dụng cụ chuẩn và cách đặt cảm biến.', true);
    return;
  }
  send(cmd, '');
};
$('#calReset').onclick = () => { if (confirm('Xóa hiệu chỉnh nhiệt độ và độ ẩm về 0?')) send({ calT: 0, calH: 0 }, ''); };
$('#thSet').onclick = () => { if (numbersValid([['th', 0, 50, false]])) send({ th: +$('#th').value }, '', ['th']); };
$('#cfgSet').onclick = () => {
  if (numbersValid([['duty', 1, 100, true], ['lim', 3, 300, true], ['cd', 0, 600, true]])) {
    send({ duty: +$('#duty').value, lim: +$('#lim').value, cd: +$('#cd').value }, '', ['duty', 'lim', 'cd']);
  }
};
$('#send').onclick = () => {
  try {
    const cmd = JSON.parse($('#cmd').value);
    if (!cmd || Array.isArray(cmd) || typeof cmd !== 'object') throw new Error();
    send(cmd);
  } catch {
    feedback('JSON không hợp lệ. Cần một object, ví dụ {"ledArray":2}.', true);
  }
};

for (const [i, name] of SONG_NAMES.entries()) {
  const b = document.createElement('button');
  b.textContent = '♪ ' + name;
  b.dataset.song = i;
  b.dataset.control = '';
  b.disabled = true;
  b.onclick = () => send({ play: i });
  $('#songs').append(b);
}
const stopSong = document.createElement('button');
stopSong.textContent = 'Tắt âm thanh';
stopSong.dataset.control = '';
stopSong.className = 'danger';
stopSong.disabled = true;
stopSong.onclick = () => send({ stop: 1 });
$('#songs').append(stopSong);

for (const b of document.querySelectorAll('[data-conn-tab]')) {
  b.onclick = () => {
    const tab = b.dataset.connTab;
    for (const x of document.querySelectorAll('[data-conn-tab]')) x.classList.toggle('on', x === b);
    $('#panelUsb').hidden = tab !== 'usb';
    $('#panelHttp').hidden = tab !== 'http';
    $('#panelMqtt').hidden = tab !== 'mqtt';
  };
}

$('#httpConn').onclick = async () => {
  const url = $('#httpUrl').value.trim();
  if (!url) { feedback('Nhập địa chỉ IP hoặc URL của ESP32.', true); return; }
  const r = await api('/api/http/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, dev: $('#httpDev').value.trim() || 'esp32-http' }),
  });
  feedback(r.ok ? `Đang kết nối tới ${url}…` : `Lỗi kết nối HTTP: ${r.body.err || r.status}`, !r.ok);
};
$('#httpDisc').onclick = async () => {
  const r = await api('/api/http/disconnect', { method: 'POST' });
  feedback(r.ok ? 'Đã ngắt kết nối WiFi HTTP.' : 'Không ngắt được HTTP.', !r.ok);
};

$('#usbRefresh').onclick = () => refreshUsbPorts();
$('#usbConn').onclick = async () => {
  const port = $('#usbPort').value;
  if (!port) { feedback('Hãy cắm cáp USB và chọn cổng COM trước.', true); return; }
  const r = await api('/api/usb/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port, baud: +$('#usbBaud').value, dev: $('#usbDev').value.trim() || 'esp32-01' }),
  });
  feedback(r.ok ? `Đang mở cổng ${port}…` : `Lỗi kết nối USB: ${r.body.err || r.status}`, !r.ok);
};
$('#usbDisc').onclick = async () => {
  const r = await api('/api/usb/disconnect', { method: 'POST' });
  feedback(r.ok ? 'Đã ngắt kết nối USB.' : 'Không ngắt được USB.', !r.ok);
};
$('#usbRawSend').onclick = async () => {
  const line = $('#usbRawInput').value.trim();
  if (!line) return;
  const r = await api('/api/usb/raw', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ line }),
  });
  if (r.ok) $('#usbRawInput').value = '';
  else feedback(`Lỗi gửi Serial: ${r.body.err || r.status}`, true);
};

try {
  const who = await api('/api/me');
  me = who.body;
  const roleName = { viewer: 'chỉ xem', operator: 'vận hành', admin: 'quản trị' }[me.role] || me.role;
  $('#who').textContent = `${me.user} · ${roleName}`;
  const ACT = { view: 'xem', control: 'điều khiển', configure: 'cấu hình', audit: 'audit', users: 'tài khoản' };
  const yes = Object.keys(ACT).filter((a) => me.can[a]).map((a) => ACT[a]);
  const no = Object.keys(ACT).filter((a) => !me.can[a]).map((a) => ACT[a]);
  $('#perm').textContent = `Đăng nhập: ${me.user} (${me.role}). Quyền: ${yes.join(', ')}.${no.length ? ` Hạn chế: ${no.join(', ')}.` : ''}`;
  refreshUsbPorts();
} catch {}

const es = new EventSource('/stream');
es.onmessage = (event) => {
  try {
    const m = JSON.parse(event.data);
    streamOpen = true;
    onExtra(m);
    state = applyMessage(state, m);
    renderDevices();
    if (m.dev) {
      rawMessages.push(m);
      if (rawMessages.length > 300) rawMessages.shift();
      if (m.dev === current) renderRaw();
    }
    render();
  } catch (error) {
    console.warn('SSE message error', error);
  }
};
es.onerror = () => { streamOpen = false; render(); };
setInterval(render, 1000);
addEventListener('resize', render);
render();

// Các trang (tab): chỉ hiện một trang một lúc, nhớ trang đang xem theo địa chỉ (#control, #data, ...).
{
  const tabs = [...document.querySelectorAll('#tabs button')];
  const panes = [...document.querySelectorAll('.tab-pane')];
  const names = tabs.map((b) => b.dataset.tab);
  const show = (name, push = true) => {
    if (!names.includes(name)) name = 'overview';
    tabs.forEach((b) => { const on = b.dataset.tab === name; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    panes.forEach((p) => { p.hidden = p.dataset.pane !== name; });
    if (push && location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
    scrollTo({ top: 0, behavior: 'instant' });
    dispatchEvent(new Event('resize'));   // canvas biểu đồ và 3D đo lại kích thước khi trang vừa hiện
  };
  tabs.forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));
  addEventListener('hashchange', () => show(location.hash.slice(1), false));
  show(location.hash.slice(1), false);
}

import('./twin-canvas.js').catch((err) => console.error('Twin init error:', err));

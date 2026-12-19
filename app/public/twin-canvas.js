// Bản sao số 3D tương tác bằng HTML5 Canvas 2D (Isometric projection, không cần WebGL/CDN).
import { readView, subscribeView } from './dashboard.js';

const $ = (s) => document.querySelector(s);
const canvas = $('#twinCanvas');
const ctx = canvas.getContext('2d');

const INSPECT = {
  sensor: ['Cảm biến nhiệt độ & độ ẩm DHT11', 'Tín hiệu DATA_RH đọc trực tiếp (trở kéo lên R27) hoặc qua Arduino Uno R3 (D8 → I2C địa chỉ 0x08). Mã lỗi E1/E2/E3 báo khi mất kết nối, đọc lỗi hoặc ngoài dải.'],
  ledR: ['LED báo đỏ (D3)', 'Điều khiển qua transistor MMBT3904 (Q18). Sáng khi quá ngưỡng nhiệt hoặc bật thủ công.'],
  ledG: ['LED báo xanh (D16)', 'Điều khiển qua transistor MMBT3904 (Q12). Chỉ báo trạng thái làm mát / thông gió.'],
  strip: ['Dải LED chiếu sáng (ARRAY_LED3 & 4)', 'Hai nhánh qua đệm N531 (U11, U12). Hỗ trợ 3 chế độ: Tắt / Bật / Nháy.'],
  pump: ['Máy bơm nước (MOTOR1)', 'Hai chân điều khiển qua IC cầu H 44950LITR (U2). Điều khiển PWM theo FSM an toàn DUNG / CHAY / LOI.'],
  fan: ['Quạt thông gió (MOTOR2)', 'Hai chân điều khiển qua IC cầu H 44950LITR (U3). Điều chỉnh tốc độ PWM 0–100% theo luật 30/28°C hoặc thủ công.'],
  board: ['Bo điều khiển trung tâm ESP32 + Uno R3', 'ESP32-DEVKITC-32E (U1) xử lý WiFi/MQTT/PWM/Web, kết hợp Uno R3 đọc cảm biến & LCD 16x2 I2C.'],
  buzzer: ['Còi báo Buzzer', 'Điều khiển bằng PWM (LEDC), phát giai điệu hoặc cảnh báo không chặn.'],
  plant: ['Khu vực cây trồng & bình nước', 'Mực nước và hạt nước tưới là minh họa trực quan theo trạng thái chạy bơm thực tế.'],
};

let camMode = 'iso';
let yaw = 0.62;
let pitch = 0.45;
let dragging = false;
let dragX = 0;
let dragMoved = false;
let hitBoxes = [];
let selectedPart = '';
let waterLevel = 76;
let fanAngle = 0;
let drops = Array.from({ length: 14 }, (_, i) => ({ t: i / 14 }));

function inspect(key) {
  selectedPart = key;
  const info = INSPECT[key];
  if (!info) return;
  $('#inspectTitle').textContent = info[0];
  $('#inspectText').textContent = info[1];
}

function setCam(mode) {
  camMode = mode;
  if (mode === 'iso') { yaw = 0.62; pitch = 0.45; }
  else if (mode === 'front') { yaw = 0.02; pitch = 0.28; }
  else if (mode === 'side') { yaw = 1.48; pitch = 0.35; }
  for (const b of document.querySelectorAll('#views button')) {
    b.classList.toggle('on', b.dataset.cam === mode);
  }
}

for (const b of document.querySelectorAll('#views button')) {
  b.onclick = () => setCam(b.dataset.cam);
}

canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  dragMoved = false;
  dragX = e.clientX;
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.clientX - dragX;
  if (Math.abs(dx) > 3) dragMoved = true;
  dragX = e.clientX;
  yaw += dx * 0.008;
});
canvas.addEventListener('pointerup', (e) => {
  if (!dragging) return;
  dragging = false;
  if (!dragMoved) {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    for (let i = hitBoxes.length - 1; i >= 0; i--) {
      const h = hitBoxes[i];
      if (Math.hypot(x - h.x, y - h.y) <= h.r) {
        inspect(h.key);
        break;
      }
    }
  }
});

function proj(x, y, z, cx, cy, scale) {
  const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
  const cosP = Math.cos(pitch), sinP = Math.sin(pitch);
  const rx = x * cosY - z * sinY;
  const rz = x * sinY + z * cosY;
  const ry = y * cosP - rz * sinP;
  const depth = y * sinP + rz * cosP;
  const p = scale / (1 + depth * 0.08);
  return { x: cx + rx * p, y: cy - ry * p, depth, s: p };
}

function drawPoly(pts, fill, stroke, lineWidth = 1.2) {
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
}

let lastFrame = performance.now();
function frame(now) {
  const dt = Math.min(0.08, (now - lastFrame) / 1000);
  lastFrame = now;

  const dpr = devicePixelRatio || 1;
  const W = canvas.clientWidth;
  const H = canvas.clientHeight;
  if (W && H && (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr))) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const view = readView();
  const tele = view.connection.ready ? view.tele : null;
  const ledR = !!tele?.ledR;
  const ledG = !!tele?.ledG;
  const stripMode = tele?.ledArray ?? 0;
  const stripOn = stripMode === 1 || (stripMode === 2 && Math.floor(now / 500) % 2 === 0);
  const pumpSt = tele?.pump?.st || 'DUNG';
  const pumpRunning = pumpSt === 'CHAY';
  const pumpFault = pumpSt === 'LOI';
  const fanDuty = tele?.fanDuty ?? 0;
  const playing = (tele?.song ?? -1) >= 0;

  if (pumpRunning) waterLevel = Math.max(12, waterLevel - dt * 2.5);
  else waterLevel = Math.min(82, waterLevel + dt * 0.8);
  $('#wBar').style.width = `${Math.round(waterLevel)}%`;
  $('#wPct').textContent = `${Math.round(waterLevel)}%`;
  if (fanDuty > 0) fanAngle += dt * (2 + fanDuty * 0.14);

  const cx = W * 0.5;
  const cy = H * 0.57;
  const scale = Math.min(W, H) * 0.25;
  const P = (x, y, z) => proj(x, y, z, cx, cy, scale);
  hitBoxes = [];

  // Sàn nhà kính (khung đế)
  const basePts = [P(-1.35, -0.55, -0.95), P(1.35, -0.55, -0.95), P(1.35, -0.55, 0.95), P(-1.35, -0.55, 0.95)];
  drawPoly(basePts, '#d7e6dc', '#8fb09c', 1.6);

  // Bình nước mô phỏng (góc phải sau)
  const tx = 0.88, tz = -0.35;
  const tankB = P(tx, -0.55, tz);
  const tankT = P(tx, 0.18, tz);
  const tw = 26 * (tankB.s / scale);
  const th = tankB.y - tankT.y;
  ctx.fillStyle = '#d8e8f2';
  ctx.strokeStyle = '#6f9cb8';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.roundRect(tankT.x - tw, tankT.y, tw * 2, th, 6);
  ctx.fill();
  ctx.stroke();
  const fillH = th * (waterLevel / 100);
  ctx.fillStyle = 'rgba(57, 133, 178, 0.55)';
  ctx.fillRect(tankT.x - tw + 2, tankB.y - fillH, tw * 2 - 4, Math.max(2, fillH - 2));
  hitBoxes.push({ x: tankT.x, y: (tankT.y + tankB.y) / 2, r: 28, key: 'plant' });

  // Chậu cây trung tâm
  const potC = P(0.05, -0.38, 0.05);
  const potB = P(0.05, -0.55, 0.05);
  ctx.fillStyle = pumpRunning ? '#6d4c3d' : '#966b56';
  ctx.beginPath();
  ctx.moveTo(potC.x - 28, potC.y);
  ctx.lineTo(potC.x + 28, potC.y);
  ctx.lineTo(potB.x + 20, potB.y);
  ctx.lineTo(potB.x - 20, potB.y);
  ctx.closePath();
  ctx.fill();
  // Lá cây
  for (const [dx, dy, ang] of [[-16, -24, -0.5], [16, -24, 0.5], [0, -34, 0]]) {
    ctx.save();
    ctx.translate(potC.x + dx * 0.7, potC.y + dy * 0.8);
    ctx.rotate(ang);
    ctx.fillStyle = pumpRunning ? '#1e9e66' : '#2a8559';
    ctx.beginPath();
    ctx.ellipse(0, 0, 14, 7, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.strokeStyle = '#256b48';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(potC.x, potC.y);
  ctx.lineTo(potC.x, potC.y - 28);
  ctx.stroke();
  hitBoxes.push({ x: potC.x, y: potC.y - 12, r: 30, key: 'plant' });

  // Máy bơm (Motor 1) + ống dẫn nước
  const pumpP = P(0.56, -0.45, 0.35);
  const nozzleP = P(0.05, 0.25, 0.05);
  ctx.strokeStyle = pumpRunning ? '#2b8cbe' : '#89a3b2';
  ctx.lineWidth = 3.2;
  ctx.beginPath();
  ctx.moveTo(tankB.x - 10, tankB.y - 10);
  ctx.lineTo(pumpP.x, pumpP.y);
  ctx.lineTo(pumpP.x, nozzleP.y - 10);
  ctx.lineTo(nozzleP.x, nozzleP.y);
  ctx.stroke();

  if (pumpRunning) {
    for (const d of drops) {
      d.t = (d.t + dt * 1.1) % 1;
      const dy = nozzleP.y + d.t * (potC.y - nozzleP.y);
      ctx.fillStyle = '#38a3e0';
      ctx.beginPath();
      ctx.arc(nozzleP.x + Math.sin(d.t * 10) * 3, dy, 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.fillStyle = pumpFault ? '#bd3f3c' : pumpRunning ? '#197653' : '#536860';
  ctx.beginPath();
  ctx.roundRect(pumpP.x - 16, pumpP.y - 14, 32, 24, 5);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 9px system-ui';
  ctx.textAlign = 'center';
  ctx.fillText('M1', pumpP.x, pumpP.y + 1);
  hitBoxes.push({ x: pumpP.x, y: pumpP.y, r: 22, key: 'pump' });

  // Bo mạch ESP32 + Uno R3 + LED R/G + Buzzer (góc trước trái)
  const brdP = P(-0.78, -0.46, 0.42);
  ctx.fillStyle = '#24352f';
  ctx.strokeStyle = selectedPart === 'board' ? '#197653' : '#131d19';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(brdP.x - 36, brdP.y - 20, 72, 36, 6);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#d3e5dc';
  ctx.font = 'bold 9px ui-monospace, monospace';
  ctx.fillText('ESP32+UNO', brdP.x, brdP.y + 10);
  hitBoxes.push({ x: brdP.x, y: brdP.y, r: 30, key: 'board' });

  // LED Đỏ & LED Xanh
  const lrP = P(-0.68, -0.35, 0.56);
  const lgP = P(-0.50, -0.35, 0.56);
  for (const [pt, isOn, col, glowCol, key] of [
    [lrP, ledR, '#ff3b30', 'rgba(255,59,48,0.45)', 'ledR'],
    [lgP, ledG, '#2fd567', 'rgba(47,213,103,0.45)', 'ledG'],
  ]) {
    if (isOn) {
      ctx.fillStyle = glowCol;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 16, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = isOn ? col : '#4a5551';
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 6.5, 0, Math.PI * 2);
    ctx.fill();
    hitBoxes.push({ x: pt.x, y: pt.y, r: 14, key });
  }

  // Buzzer
  const buzP = P(-0.92, -0.35, 0.54);
  ctx.fillStyle = '#1b1d20';
  ctx.beginPath();
  ctx.arc(buzP.x, buzP.y, 8, 0, Math.PI * 2);
  ctx.fill();
  if (playing) {
    const r = 11 + ((now / 15) % 12);
    ctx.strokeStyle = 'rgba(25,118,83,0.55)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(buzP.x, buzP.y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  hitBoxes.push({ x: buzP.x, y: buzP.y, r: 14, key: 'buzzer' });

  // Quạt thông gió (Motor 2) trên vách phải
  const fanP = P(1.12, 0.12, -0.05);
  ctx.fillStyle = '#dce6e0';
  ctx.strokeStyle = fanDuty > 0 ? '#197653' : '#7b9487';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(fanP.x, fanP.y, 22, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.save();
  ctx.translate(fanP.x, fanP.y);
  ctx.rotate(fanAngle);
  ctx.fillStyle = fanDuty > 0 ? '#197653' : '#657a70';
  for (let i = 0; i < 4; i++) {
    ctx.rotate(Math.PI / 2);
    ctx.beginPath();
    ctx.ellipse(9, 0, 8, 3.5, 0.25, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
  hitBoxes.push({ x: fanP.x, y: fanP.y, r: 24, key: 'fan' });

  // Cảm biến DHT11 (góc trái trên)
  const dhtP = P(-0.92, 0.35, -0.45);
  ctx.fillStyle = '#2d82b5';
  ctx.beginPath();
  ctx.roundRect(dhtP.x - 12, dhtP.y - 14, 24, 24, 4);
  ctx.fill();
  ctx.fillStyle = '#ffffffec';
  ctx.strokeStyle = '#9cc4dc';
  ctx.lineWidth = 1;
  const tagText = tele?.t != null ? `${tele.t}°C · ${tele.h ?? '--'}%` : 'DHT11 --';
  const twTag = Math.max(64, ctx.measureText(tagText).width + 14);
  ctx.beginPath();
  ctx.roundRect(dhtP.x - twTag / 2, dhtP.y - 38, twTag, 20, 6);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#1b322b';
  ctx.font = 'bold 10px system-ui';
  ctx.fillText(tagText, dhtP.x, dhtP.y - 25);
  hitBoxes.push({ x: dhtP.x, y: dhtP.y - 10, r: 28, key: 'sensor' });

  // Khung mái nhà kính & Dải LED 3/4 trên nóc
  const roof = [
    P(-1.35, 0.45, -0.95), P(1.35, 0.45, -0.95), P(1.35, 0.45, 0.95), P(-1.35, 0.45, 0.95),
    P(-1.35, 0.85, 0), P(1.35, 0.85, 0),
  ];
  const bot = [
    P(-1.35, -0.55, -0.95), P(1.35, -0.55, -0.95), P(1.35, -0.55, 0.95), P(-1.35, -0.55, 0.95),
  ];
  ctx.strokeStyle = 'rgba(84, 128, 106, 0.45)';
  ctx.lineWidth = 1.4;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.moveTo(bot[i].x, bot[i].y);
    ctx.lineTo(roof[i].x, roof[i].y);
    ctx.stroke();
  }
  drawPoly([roof[0], roof[1], roof[5], roof[4]], 'rgba(255,255,255,0.12)', 'rgba(84,128,106,0.45)', 1.3);
  drawPoly([roof[3], roof[2], roof[5], roof[4]], 'rgba(255,255,255,0.16)', 'rgba(84,128,106,0.55)', 1.3);

  // Dải LED 3 & 4 trên nóc
  const s1a = P(-0.85, 0.68, -0.18), s1b = P(0.85, 0.68, -0.18);
  const s2a = P(-0.85, 0.68, 0.18), s2b = P(0.85, 0.68, 0.18);
  for (const [a, b] of [[s1a, s1b], [s2a, s2b]]) {
    if (stripOn) {
      ctx.strokeStyle = 'rgba(255, 214, 102, 0.38)';
      ctx.lineWidth = 12;
      ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    ctx.strokeStyle = stripOn ? '#ffe07d' : '#859b90';
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }
  hitBoxes.push({ x: (s1a.x + s1b.x) / 2, y: (s1a.y + s2a.y) / 2, r: 34, key: 'strip' });

  requestAnimationFrame(frame);
}

subscribeView(() => {});
requestAnimationFrame(frame);

// Bản sao số 3D nhà kính bằng Three.js (WebGL). Dùng chung cho web (twin-canvas.js) và app mobile (m/app.js).
// Mô hình chỉ ĐỌC trạng thái qua getView() mỗi khung hình; không gửi lệnh nào.
import * as THREE from 'three';
import { OrbitControls } from './vendor/three/OrbitControls.js';

// Mô tả từng bộ phận (không ghi số GPIO cứng: kit lab thật khác sơ đồ TH01).
export const PARTS = {
  sensor: ['Cảm biến nhiệt độ & độ ẩm DHT11', 'Tín hiệu DATA_RH đọc trực tiếp (trở kéo lên R27) hoặc qua Arduino Uno R3 (D8 → I2C địa chỉ 0x08). Mã lỗi E1/E2/E3 báo khi mất kết nối, đọc lỗi hoặc ngoài dải.'],
  ledR: ['LED báo đỏ (D3)', 'Điều khiển qua transistor MMBT3904 (Q18). Sáng khi quá ngưỡng nhiệt hoặc bật thủ công.'],
  ledG: ['LED báo xanh (D16)', 'Điều khiển qua transistor MMBT3904 (Q12). Chỉ báo trạng thái làm mát / thông gió.'],
  strip: ['Dải LED chiếu sáng (ARRAY_LED3 & 4)', 'Hai nhánh qua đệm N531 (U11, U12). Hỗ trợ 3 chế độ: Tắt / Bật / Nháy.'],
  pump: ['Máy bơm nước (MOTOR1)', 'Hai chân điều khiển qua IC cầu H 44950LITR (U2). Điều khiển PWM theo FSM an toàn DUNG / CHAY / LOI.'],
  fan: ['Quạt thông gió (MOTOR2)', 'Hai chân điều khiển qua IC cầu H 44950LITR (U3). Điều chỉnh tốc độ PWM 0–100% theo luật 30/28°C hoặc thủ công.'],
  board: ['Bo điều khiển trung tâm ESP32 + Uno R3', 'ESP32-DEVKITC-32E (U1) xử lý WiFi/MQTT/PWM/Web, kết hợp Uno R3 đọc DHT11 và cảm biến mưa, cùng màn hình LCD 16x2 I2C.'],
  lcd: ['Màn hình LCD 16x2 (I2C)', 'Hiển thị số đo ngay trên bo: dòng 1 là nhiệt độ và độ ẩm DHT11, dòng 2 là tình trạng mưa và máy bơm. Nối bus I2C chung với Uno R3, cập nhật mỗi giây.'],
  rain: ['Cảm biến mưa YL-83', 'Tấm cảm biến đặt ngoài mái, tín hiệu tương tự đi vào Uno R3 (kênh ADC) rồi gửi sang ESP32 qua I2C. Giá trị càng cao thì tấm càng ướt; từ 30% trở lên tính là đang mưa.'],
  buzzer: ['Còi báo Buzzer', 'Điều khiển bằng PWM (LEDC), phát giai điệu hoặc cảnh báo không chặn.'],
  plant: ['Khu vực cây trồng & bình nước', 'Mực nước và hạt nước tưới là minh họa trực quan theo trạng thái chạy bơm thực tế.'],
};

export const CAMERAS = {
  iso: { pos: [6.4, 4.6, 7.4], target: [0, 1.0, 0] },
  front: { pos: [0, 2.4, 11.6], target: [0, 1.2, 0] },
  side: { pos: [11.4, 2.8, 0.6], target: [0, 1.2, 0] },
  top: { pos: [0.01, 10.5, 0.4], target: [0, 0, 0] },
};

const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);

function canvasTexture(w, h, draw) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  draw(g, w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return { tex, g, w, h, c };
}

function glowTexture() {
  return canvasTexture(128, 128, (g, w, h) => {
    const grd = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.35, 'rgba(255,255,255,0.35)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd; g.fillRect(0, 0, w, h);
  }).tex;
}

export function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch { return false; }
}

/**
 * @param {object} o
 * @param {HTMLCanvasElement} o.canvas
 * @param {() => {tele:any, connection:any, device:any}} o.getView
 * @param {(key:string)=>void} [o.onSelect]
 * @param {(s:{water:number})=>void} [o.onStats]
 * @param {boolean} [o.compact]  tiết kiệm pin: bóng đổ nhỏ, pixel ratio thấp, tự xoay chậm
 * @param {() => {onAt:number, offAt:number}} [o.getRule]
 */
export function createTwin({ canvas, getView, onSelect, onStats, compact = false, getRule }) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: !compact, alpha: false, powerPreference: 'default' });
  } catch (error) {
    console.warn('WebGL không khả dụng', error);
    return null;
  }
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, compact ? 1.75 : 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const bgCool = new THREE.Color('#cfe5f1');
  const bgMid = new THREE.Color('#e3eee6');
  const bgHot = new THREE.Color('#f6d9bd');
  const bgOff = new THREE.Color('#dfe4e2');
  scene.background = bgMid.clone();
  scene.fog = new THREE.Fog(scene.background, 14, 36);

  const camera = new THREE.PerspectiveCamera(compact ? 46 : 38, 1, 0.1, 80);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.minDistance = 3.2;
  controls.maxDistance = 22;
  controls.maxPolarAngle = Math.PI / 2 - 0.04;
  controls.autoRotate = compact;
  controls.autoRotateSpeed = 0.7;
  canvas.style.touchAction = 'none';

  // ---------- ánh sáng ----------
  const hemi = new THREE.HemisphereLight('#ffffff', '#b9c9bd', 1.05);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight('#fff4e2', 2.1);
  sun.position.set(6, 11, 7);
  sun.castShadow = true;
  sun.shadow.mapSize.set(compact ? 1024 : 2048, compact ? 1024 : 2048);
  Object.assign(sun.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9, near: 1, far: 30 });
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  scene.add(sun);

  // ---------- vật liệu ----------
  const M = {
    ground: new THREE.MeshStandardMaterial({ color: '#cfe0cf', roughness: 1 }),
    slab: new THREE.MeshStandardMaterial({ color: '#b7c1bc', roughness: 0.9 }),
    frame: new THREE.MeshStandardMaterial({ color: '#dfe8e3', roughness: 0.35, metalness: 0.55 }),
    soil: new THREE.MeshStandardMaterial({ color: '#5b4033', roughness: 1 }),
    bedWall: new THREE.MeshStandardMaterial({ color: '#a77c5a', roughness: 0.8 }),
    pot: new THREE.MeshStandardMaterial({ color: '#b6775a', roughness: 0.85 }),
    stem: new THREE.MeshStandardMaterial({ color: '#2f7a4f', roughness: 0.8 }),
    leaf: new THREE.MeshStandardMaterial({ color: '#2f9e60', roughness: 0.65 }),
    pipe: new THREE.MeshStandardMaterial({ color: '#8fa4b2', roughness: 0.4, metalness: 0.3 }),
    pipeOn: new THREE.MeshStandardMaterial({ color: '#3d9bd0', roughness: 0.3, metalness: 0.3, emissive: '#1b6ea0', emissiveIntensity: 0 }),
    board: new THREE.MeshStandardMaterial({ color: '#26382f', roughness: 0.5 }),
    boardTrim: new THREE.MeshStandardMaterial({ color: '#d4e3da', roughness: 0.5 }),
    pump: new THREE.MeshStandardMaterial({ color: '#4d6a5f', roughness: 0.5, metalness: 0.25, emissive: '#000', emissiveIntensity: 1 }),
    glass: new THREE.MeshPhysicalMaterial({ color: '#cfeee6', roughness: 0.05, transmission: 0, transparent: true, opacity: 0.2, side: THREE.DoubleSide, depthWrite: false }),
    glassEdge: new THREE.LineBasicMaterial({ color: '#88b6a0', transparent: true, opacity: 0.55 }),
    tank: new THREE.MeshPhysicalMaterial({ color: '#dff0f8', roughness: 0.1, transparent: true, opacity: 0.28, depthWrite: false }),
    water: new THREE.MeshStandardMaterial({ color: '#3a95cf', roughness: 0.15, transparent: true, opacity: 0.8 }),
    dark: new THREE.MeshStandardMaterial({ color: '#1b1d20', roughness: 0.6 }),
    fanBlade: new THREE.MeshStandardMaterial({ color: '#6f857b', roughness: 0.4, metalness: 0.3 }),
    sensor: new THREE.MeshStandardMaterial({ color: '#2d82b5', roughness: 0.5 }),
    stripOff: new THREE.MeshStandardMaterial({ color: '#8ea298', roughness: 0.5, emissive: '#ffcf5a', emissiveIntensity: 0 }),
    hit: new THREE.MeshBasicMaterial({ visible: false }),
  };

  const pickables = [];
  const keyRoots = {};
  const mk = (geo, mat, { cast = true, receive = true } = {}) => {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = cast; m.receiveShadow = receive;
    return m;
  };
  function tag(obj, key, hitSize) {
    obj.userData.key = key;
    keyRoots[key] = obj;
    if (hitSize) {
      const h = new THREE.Mesh(new THREE.BoxGeometry(...hitSize), M.hit);
      obj.add(h);
      pickables.push(h);
    }
    obj.traverse((c) => { if (c.isMesh && c.material !== M.glass && c.material !== M.tank) pickables.push(c); });
  }
  function pipeBetween(a, b, r = 0.045, mat = M.pipe) {
    const va = new THREE.Vector3(...a), vb = new THREE.Vector3(...b);
    const len = va.distanceTo(vb);
    const m = mk(new THREE.CylinderGeometry(r, r, len, 10), mat, { receive: false });
    m.position.copy(va).add(vb).multiplyScalar(0.5);
    m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), vb.clone().sub(va).normalize());
    return m;
  }

  // ---------- nền đất & sàn ----------
  const ground = mk(new THREE.CircleGeometry(70, 64), M.ground, { cast: false });
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);
  const grid = new THREE.GridHelper(40, 40, '#b9cdbf', '#c6d8c9');
  grid.position.y = 0.005;
  grid.material.transparent = true; grid.material.opacity = 0.5;
  scene.add(grid);
  const slab = mk(new THREE.BoxGeometry(6.6, 0.16, 4.6), M.slab);
  slab.position.y = 0.08;
  scene.add(slab);

  // ---------- khung & kính ----------
  const W = 3, D = 2, H = 1.9, R = 2.95; // nửa rộng, nửa sâu, cao tường, cao nóc
  const house = new THREE.Group();
  scene.add(house);
  const frameBox = (sx, sy, sz, x, y, z) => {
    const m = mk(new THREE.BoxGeometry(sx, sy, sz), M.frame);
    m.position.set(x, y, z);
    house.add(m);
    return m;
  };
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) frameBox(0.1, H, 0.1, sx * W, 0.16 + H / 2, sz * D);
  for (const x of [-1.5, 0, 1.5]) for (const sz of [-1, 1]) frameBox(0.07, H, 0.07, x, 0.16 + H / 2, sz * D);
  for (const sz of [-1, 1]) frameBox(2 * W + 0.1, 0.07, 0.07, 0, 0.16 + H, sz * D);
  for (const sx of [-1, 1]) frameBox(0.07, 0.07, 2 * D, sx * W, 0.16 + H, 0);
  frameBox(2 * W + 0.1, 0.09, 0.09, 0, 0.16 + R, 0); // thanh nóc
  const roofLen = Math.hypot(D, R - H);
  const roofAng = Math.atan2(R - H, D);
  for (const x of [-W, -1.5, 0, 1.5, W]) {
    for (const sz of [-1, 1]) {
      const rafter = frameBox(0.06, 0.06, roofLen, x, 0.16 + (H + R) / 2, sz * D / 2);
      rafter.rotation.x = sz * roofAng;
    }
  }
  // kính: 2 mặt dài, 2 đầu hồi tam giác, 2 mái dốc
  const glassGroup = new THREE.Group();
  house.add(glassGroup);
  for (const sz of [-1, 1]) {
    const p = new THREE.Mesh(new THREE.PlaneGeometry(2 * W, H), M.glass);
    p.position.set(0, 0.16 + H / 2, sz * D);
    glassGroup.add(p);
  }
  const gable = new THREE.Shape();
  gable.moveTo(-D, 0); gable.lineTo(D, 0); gable.lineTo(0, R - H); gable.closePath();
  for (const sx of [-1, 1]) {
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(2 * D, H), M.glass);
    wall.rotation.y = Math.PI / 2;
    wall.position.set(sx * W, 0.16 + H / 2, 0);
    glassGroup.add(wall);
    const tri = new THREE.Mesh(new THREE.ShapeGeometry(gable), M.glass);
    tri.rotation.y = Math.PI / 2;
    tri.position.set(sx * W, 0.16 + H, 0);
    glassGroup.add(tri);
  }
  for (const sz of [-1, 1]) {
    const roof = new THREE.Mesh(new THREE.PlaneGeometry(2 * W, roofLen), M.glass);
    roof.rotation.x = -Math.PI / 2 + sz * roofAng;
    roof.position.set(0, 0.16 + (H + R) / 2, sz * D / 2);
    glassGroup.add(roof);
  }
  glassGroup.renderOrder = 5;

  // ---------- luống cây ----------
  const plants = [];
  const leafGeo = new THREE.SphereGeometry(0.17, 12, 8);
  leafGeo.scale(1, 0.28, 0.62);
  const beds = new THREE.Group();
  scene.add(beds);
  for (const sz of [-1, 1]) {
    const bed = mk(new THREE.BoxGeometry(5.2, 0.34, 0.95), M.bedWall);
    bed.position.set(-0.25, 0.33, sz * 0.95);
    beds.add(bed);
    const soil = mk(new THREE.BoxGeometry(5.0, 0.06, 0.78), M.soil, { cast: false });
    soil.position.set(-0.25, 0.51, sz * 0.95);
    beds.add(soil);
    for (let i = 0; i < 7; i++) {
      const g = new THREE.Group();
      g.position.set(-2.55 + i * 0.7, 0.53, sz * 0.95);
      const stem = mk(new THREE.CylinderGeometry(0.022, 0.03, 0.4, 6), M.stem);
      stem.position.y = 0.2;
      g.add(stem);
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2 + i;
        const leaf = mk(leafGeo, M.leaf);
        leaf.position.set(Math.cos(a) * 0.14, 0.18 + (k % 3) * 0.1, Math.sin(a) * 0.14);
        leaf.rotation.set(0, -a, 0.45);
        g.add(leaf);
      }
      g.userData.phase = Math.random() * 6.28;
      beds.add(g);
      plants.push(g);
    }
  }
  tag(beds, 'plant');

  // ---------- bình nước, bơm, đường ống tưới ----------
  const tankGroup = new THREE.Group();
  tankGroup.position.set(2.45, 0.16, -1.45);
  const tankShell = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 1.15, 28, 1, true), M.tank);
  tankShell.position.y = 0.575;
  tankShell.renderOrder = 6;
  const tankBottom = mk(new THREE.CylinderGeometry(0.42, 0.42, 0.04, 28), M.frame);
  tankBottom.position.y = 0.02;
  const waterMesh = mk(new THREE.CylinderGeometry(0.4, 0.4, 1.1, 28), M.water, { cast: false });
  waterMesh.renderOrder = 4;
  tankGroup.add(tankShell, tankBottom, waterMesh);
  scene.add(tankGroup);
  tag(tankGroup, 'plant');
  let water = 76;
  const setWater = (pct) => {
    const f = Math.max(0.04, pct / 100);
    waterMesh.scale.y = f;
    waterMesh.position.y = 0.04 + (1.1 * f) / 2;
  };
  setWater(water);

  const pumpGroup = new THREE.Group();
  pumpGroup.position.set(1.55, 0.16, -1.45);
  const pumpBody = mk(new THREE.BoxGeometry(0.5, 0.34, 0.34), M.pump);
  pumpBody.position.y = 0.17;
  const pumpMotor = mk(new THREE.CylinderGeometry(0.13, 0.13, 0.3, 16), M.pump);
  pumpMotor.rotation.z = Math.PI / 2; pumpMotor.position.set(-0.3, 0.17, 0);
  const pumpLamp = mk(new THREE.SphereGeometry(0.045, 12, 8), new THREE.MeshStandardMaterial({ color: '#777', emissive: '#000' }), { cast: false });
  pumpLamp.position.set(0.1, 0.38, 0.12);
  pumpGroup.add(pumpBody, pumpMotor, pumpLamp);
  scene.add(pumpGroup);
  tag(pumpGroup, 'pump', [0.9, 0.55, 0.55]);
  pumpGroup.children[pumpGroup.children.length - 1].position.set(-0.1, 0.2, 0);

  const pipes = new THREE.Group();
  scene.add(pipes);
  const pipeMeshes = [];
  const addPipe = (a, b, r) => { const p = pipeBetween(a, b, r, M.pipe); pipes.add(p); pipeMeshes.push(p); return p; };
  addPipe([2.1, 0.36, -1.45], [1.8, 0.36, -1.45], 0.05);
  addPipe([1.3, 0.36, -1.45], [-2.7, 0.36, -1.45], 0.045);
  addPipe([-2.7, 0.36, -1.45], [-2.7, 1.65, -1.45], 0.045);
  addPipe([-2.7, 1.65, -1.45], [-2.7, 1.65, 1.45], 0.04);
  const heads = [];
  for (const sz of [-1, 1]) {
    addPipe([-2.7, 1.65, sz * 0.95], [2.4, 1.65, sz * 0.95], 0.035);
    for (let i = 0; i < 5; i++) {
      const x = -2.1 + i * 1.1;
      const head = mk(new THREE.CylinderGeometry(0.03, 0.05, 0.1, 10), M.dark, { receive: false });
      head.position.set(x, 1.6, sz * 0.95);
      pipes.add(head);
      heads.push([x, 1.55, sz * 0.95]);
    }
  }
  pipes.children.forEach((c) => { if (c.isMesh) c.castShadow = true; });

  // hạt nước: mỗi vòi có 14 hạt rơi xuống luống
  const DROPS_PER = 14;
  const dropCount = heads.length * DROPS_PER;
  const dropPos = new Float32Array(dropCount * 3);
  const dropT = new Float32Array(dropCount);
  for (let i = 0; i < dropCount; i++) dropT[i] = Math.random();
  const dropGeo = new THREE.BufferGeometry();
  dropGeo.setAttribute('position', new THREE.BufferAttribute(dropPos, 3));
  const dropMat = new THREE.PointsMaterial({ color: '#52b4ee', size: compact ? 0.075 : 0.06, transparent: true, opacity: 0, depthWrite: false });
  const drops = new THREE.Points(dropGeo, dropMat);
  drops.frustumCulled = false;
  scene.add(drops);

  // ---------- quạt thông gió (tường phải) ----------
  const fanGroup = new THREE.Group();
  fanGroup.position.set(W + 0.02, 1.35, 0);
  fanGroup.rotation.y = Math.PI / 2;
  const fanRing = mk(new THREE.TorusGeometry(0.5, 0.07, 12, 32), M.frame);
  const fanHub = mk(new THREE.CylinderGeometry(0.1, 0.1, 0.12, 16), M.dark);
  fanHub.rotation.x = Math.PI / 2;
  const fanRotor = new THREE.Group();
  for (let i = 0; i < 4; i++) {
    const blade = mk(new THREE.BoxGeometry(0.4, 0.16, 0.02), M.fanBlade);
    blade.position.x = 0.25;
    blade.rotation.x = 0.35;
    const arm = new THREE.Group();
    arm.rotation.z = (i * Math.PI) / 2;
    arm.add(blade);
    fanRotor.add(arm);
  }
  const fanBack = mk(new THREE.CylinderGeometry(0.5, 0.5, 0.03, 32), new THREE.MeshStandardMaterial({ color: '#cdd9d3', roughness: 0.5 }), { cast: false });
  fanBack.rotation.x = Math.PI / 2; fanBack.position.z = -0.03;
  fanGroup.add(fanRing, fanBack, fanHub, fanRotor);
  house.add(fanGroup);
  tag(fanGroup, 'fan', [1.2, 1.2, 0.5]);

  // luồng gió thổi ra ngoài
  const AIR = 40;
  const airPos = new Float32Array(AIR * 3);
  const airT = new Float32Array(AIR);
  const airOff = new Float32Array(AIR * 2);
  for (let i = 0; i < AIR; i++) { airT[i] = Math.random(); airOff[i * 2] = (Math.random() - 0.5) * 0.8; airOff[i * 2 + 1] = (Math.random() - 0.5) * 0.8; }
  const airGeo = new THREE.BufferGeometry();
  airGeo.setAttribute('position', new THREE.BufferAttribute(airPos, 3));
  const airMat = new THREE.PointsMaterial({ color: '#ffffff', size: 0.07, transparent: true, opacity: 0, depthWrite: false });
  const air = new THREE.Points(airGeo, airMat);
  air.frustumCulled = false;
  scene.add(air);

  // ---------- bo mạch điều khiển ----------
  const boardGroup = new THREE.Group();
  boardGroup.position.set(-2.35, 0, 1.55);
  const post = mk(new THREE.CylinderGeometry(0.05, 0.05, 1.0, 10), M.frame);
  post.position.y = 0.66;
  const box = mk(new THREE.BoxGeometry(1.5, 0.98, 0.26), M.board);
  box.position.y = 1.42;
  const trim = mk(new THREE.BoxGeometry(1.56, 0.04, 0.3), M.boardTrim);
  trim.position.y = 1.93;
  boardGroup.add(post, box, trim);
  const lcd = canvasTexture(512, 192, () => {});
  const lcdBezel = mk(new THREE.BoxGeometry(1.3, 0.5, 0.04), M.dark, { cast: false });
  lcdBezel.position.set(0, 1.6, 0.14);
  boardGroup.add(lcdBezel);
  const lcdMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.18, 0.42), new THREE.MeshBasicMaterial({ map: lcd.tex }));
  lcdMesh.position.set(0, 1.6, 0.165);
  boardGroup.add(lcdMesh);
  const mkLed = (color, x) => {
    const mat = new THREE.MeshStandardMaterial({ color: '#3a4340', emissive: color, emissiveIntensity: 0 });
    const m = mk(new THREE.SphereGeometry(0.06, 16, 12), mat, { cast: false });
    m.position.set(x, 1.08, 0.14);
    boardGroup.add(m);
    return { mat, mesh: m, color: new THREE.Color(color) };
  };
  const ledRed = mkLed('#ff3b30', -0.55);
  const ledGreen = mkLed('#2fd567', -0.35);
  const buzzMat = new THREE.MeshStandardMaterial({ color: '#17191c', roughness: 0.5 });
  const buzzer = mk(new THREE.CylinderGeometry(0.09, 0.09, 0.09, 20), buzzMat, { cast: false });
  buzzer.rotation.x = Math.PI / 2; buzzer.position.set(0.55, 1.08, 0.17);
  boardGroup.add(buzzer);
  scene.add(boardGroup);
  tag(boardGroup, 'board');
  // LED và buzzer là bộ phận riêng để bấm chọn
  keyRoots.ledR = ledRed.mesh; keyRoots.ledG = ledGreen.mesh; keyRoots.buzzer = buzzer;
  keyRoots.lcd = lcdBezel; lcdBezel.userData.key = 'lcd'; lcdMesh.userData.key = 'lcd';
  pickables.push(lcdBezel, lcdMesh);
  for (const [k, o] of [['ledR', ledRed.mesh], ['ledG', ledGreen.mesh], ['buzzer', buzzer]]) {
    o.userData.key = k;
    const h = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 6), M.hit);
    h.userData.key = k;
    o.add(h);
    pickables.push(o, h);
  }
  const waves = [0, 1, 2].map((i) => {
    const w = new THREE.Mesh(new THREE.RingGeometry(0.1, 0.12, 32), new THREE.MeshBasicMaterial({ color: '#2f9e72', transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
    w.position.set(0.55, 1.08, 0.22);
    boardGroup.add(w);
    w.userData.i = i;
    return w;
  });

  // ---------- cảm biến DHT11 + nhãn số đo ----------
  const sensorGroup = new THREE.Group();
  sensorGroup.position.set(-2.35, 0, -1.55);
  const sPole = mk(new THREE.CylinderGeometry(0.03, 0.03, 1.2, 8), M.frame);
  sPole.position.y = 0.76;
  const sBody = mk(new THREE.BoxGeometry(0.26, 0.34, 0.16), M.sensor);
  sBody.position.y = 1.5;
  const sGrill = mk(new THREE.BoxGeometry(0.2, 0.2, 0.02), new THREE.MeshStandardMaterial({ color: '#10405c', roughness: 0.9 }), { cast: false });
  sGrill.position.set(0, 1.5, 0.09);
  sensorGroup.add(sPole, sBody, sGrill);
  const tagTex = canvasTexture(320, 110, () => {});
  const tagSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tagTex.tex, depthTest: false, transparent: true }));
  tagSprite.scale.set(1.5, 0.52, 1);
  tagSprite.position.set(0, 2.05, 0);
  tagSprite.renderOrder = 20;
  sensorGroup.add(tagSprite);
  scene.add(sensorGroup);
  tag(sensorGroup, 'sensor', [0.5, 0.7, 0.4]);
  sensorGroup.children[sensorGroup.children.length - 1].position.y = 1.5;

  // ---------- cảm biến mưa YL-83 (ngoài mái) + mưa rơi ----------
  const RAIN_WET = 30; // % ướt từ ngưỡng này trở lên tính là đang mưa
  const rainGroup = new THREE.Group();
  rainGroup.position.set(1.7, 0, 2.75);
  const rMast = mk(new THREE.CylinderGeometry(0.03, 0.03, 2.2, 8), M.frame);
  rMast.position.y = 1.1;
  const rPlateTex = canvasTexture(256, 180, (g, w, h) => {
    g.fillStyle = '#5a3b2a'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#d9b36b'; g.lineWidth = 7; g.lineCap = 'round';
    for (let i = 0; i < 9; i++) {
      const y = 18 + i * 18;
      g.beginPath();
      if (i % 2 === 0) { g.moveTo(14, y); g.lineTo(w - 40, y); g.moveTo(w - 40, y); g.lineTo(w - 40, y + 18); }
      else { g.moveTo(w - 14, y); g.lineTo(40, y); }
      g.stroke();
    }
  });
  const rPlateMat = new THREE.MeshStandardMaterial({ map: rPlateTex.tex, roughness: 0.55, emissive: '#2b6fb0', emissiveIntensity: 0 });
  const rPlate = mk(new THREE.BoxGeometry(0.52, 0.025, 0.37), rPlateMat);
  rPlate.position.set(0, 2.28, 0); rPlate.rotation.x = -0.4;
  const rModule = mk(new THREE.BoxGeometry(0.26, 0.2, 0.04), new THREE.MeshStandardMaterial({ color: '#1d4f91', roughness: 0.5 }));
  rModule.position.set(0, 1.9, 0.07);
  const rLedMat = new THREE.MeshStandardMaterial({ color: '#3a4340', emissive: '#ff3b30', emissiveIntensity: 0 });
  const rLed = mk(new THREE.SphereGeometry(0.025, 12, 8), rLedMat, { cast: false });
  rLed.position.set(0.08, 1.9, 0.1);
  rainGroup.add(rMast, rPlate, rModule, rLed);
  const rainTagTex = canvasTexture(320, 110, () => {});
  const rainTag = new THREE.Sprite(new THREE.SpriteMaterial({ map: rainTagTex.tex, depthTest: false, transparent: true }));
  rainTag.scale.set(0.95, 0.33, 1);
  rainTag.position.set(0, 2.85, 0);
  rainTag.renderOrder = 20;
  rainGroup.add(rainTag);
  scene.add(rainGroup);
  tag(rainGroup, 'rain', [0.8, 0.9, 0.6]);
  rainGroup.children[rainGroup.children.length - 1].position.y = 2.1;
  const RAIN_N = compact ? 160 : 320;
  const rainPos = new Float32Array(RAIN_N * 3);
  const rainT = new Float32Array(RAIN_N);
  const rainXZ = new Float32Array(RAIN_N * 2);
  for (let i = 0; i < RAIN_N; i++) { rainT[i] = Math.random(); rainXZ[i * 2] = (Math.random() - 0.5) * 9.5; rainXZ[i * 2 + 1] = (Math.random() - 0.5) * 7.5; }
  const rainGeo = new THREE.BufferGeometry();
  rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPos, 3));
  const rainMat = new THREE.PointsMaterial({ color: '#3f86cc', size: 0.1, transparent: true, opacity: 0, depthWrite: false });
  const rainPts = new THREE.Points(rainGeo, rainMat);
  rainPts.frustumCulled = false;
  scene.add(rainPts);

  // ---------- dải LED chiếu sáng dưới mái ----------
  const stripGroup = new THREE.Group();
  const stripMeshes = [];
  for (const sz of [-1, 1]) {
    const s = mk(new THREE.BoxGeometry(4.6, 0.06, 0.12), M.stripOff.clone(), { cast: false });
    // bám dưới mái dốc: mái cao dần về giữa nên hạ y theo độ dốc
    s.position.set(0, 0, sz * 0.55);
    s.position.y = 0.16 + R - 0.12 - (Math.abs(sz * 0.55) * (R - H)) / D - 0.14;
    stripGroup.add(s);
    stripMeshes.push(s);
  }
  scene.add(stripGroup);
  tag(stripGroup, 'strip', null);
  const glowTex = glowTexture();
  const stripLights = [];
  const stripGlows = [];
  for (const sz of [-1, 1]) {
    const l = new THREE.PointLight('#ffd681', 0, 7, 1.6);
    l.position.set(0, stripMeshes[0].position.y - 0.2, sz * 0.55);
    scene.add(l);
    stripLights.push(l);
    for (const x of [-1.6, 0, 1.6]) {
      const g = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: '#ffd681', transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
      g.scale.set(1.6, 1.6, 1);
      g.position.set(x, stripMeshes[0].position.y - 0.05, sz * 0.55);
      scene.add(g);
      stripGlows.push(g);
    }
  }
  // vùng bấm rộng cho dải LED
  const stripHit = new THREE.Mesh(new THREE.BoxGeometry(4.8, 0.5, 1.5), M.hit);
  stripHit.position.set(0, stripMeshes[0].position.y, 0);
  stripHit.userData.key = 'strip';
  stripGroup.add(stripHit);
  pickables.push(stripHit);

  // ---------- chọn bộ phận ----------
  const selBox = new THREE.Box3Helper(new THREE.Box3(), '#1f9d6a');
  selBox.visible = false;
  selBox.material.depthTest = false;
  selBox.renderOrder = 30;
  scene.add(selBox);
  let selected = '';
  const rootsOf = (key) => (key === 'plant' ? [beds, tankGroup] : keyRoots[key] ? [keyRoots[key]] : []);
  function fitSelection() {
    selBox.box.makeEmpty();
    for (const o of rootsOf(selected)) selBox.box.expandByObject(o);
  }
  function select(key) {
    selected = key;
    selBox.visible = rootsOf(key).length > 0;
    if (selBox.visible) fitSelection();
  }
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let down = null;
  canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; controls.autoRotate = false; });
  canvas.addEventListener('pointerup', (e) => {
    if (!down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    const quick = performance.now() - down.t < 600;
    down = null;
    if (moved > 6 || !quick) return;
    const r = canvas.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    if (!hit) return;
    let o = hit.object;
    while (o && !o.userData.key) o = o.parent;
    if (o?.userData.key) { select(o.userData.key); onSelect?.(o.userData.key); }
  });

  // ---------- camera ----------
  let tween = null;
  function setCam(name, instant = false) {
    const c = CAMERAS[name] || CAMERAS.iso;
    controls.autoRotate = false;
    const to = { p: new THREE.Vector3(...c.pos), t: new THREE.Vector3(...c.target) };
    if (instant) { camera.position.copy(to.p); controls.target.copy(to.t); controls.update(); return; }
    tween = { from: { p: camera.position.clone(), t: controls.target.clone() }, to, k: 0 };
  }
  setCam('iso', true);

  // ---------- khung hình ----------
  let fanAngle = 0;
  let lastLcd = '';
  let lastTag = '';
  let running = true;
  let visible = true;
  let last = performance.now();
  let statClock = 0;
  const bg = new THREE.Color();

  function drawTag(text, tone) {
    if (text === lastTag + tone) return;
    lastTag = text + tone;
    const { g, w, h } = tagTex;
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(255,255,255,0.94)';
    g.strokeStyle = tone;
    g.lineWidth = 6;
    g.beginPath(); g.roundRect(6, 6, w - 12, h - 12, 22); g.fill(); g.stroke();
    g.fillStyle = '#1b322b';
    g.font = '700 46px system-ui, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, w / 2, h / 2 + 2);
    tagTex.tex.needsUpdate = true;
  }
  let lastRainTag = '';
  function drawRainTag(text, tone) {
    if (text === lastRainTag + tone) return;
    lastRainTag = text + tone;
    const { g, w, h } = rainTagTex;
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(255,255,255,0.94)';
    g.strokeStyle = tone;
    g.lineWidth = 6;
    g.beginPath(); g.roundRect(6, 6, w - 12, h - 12, 22); g.fill(); g.stroke();
    g.fillStyle = '#1b322b';
    g.font = '700 44px system-ui, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, w / 2, h / 2 + 2);
    rainTagTex.tex.needsUpdate = true;
  }
  function drawLcd(l1, l2) {
    const key = l1 + '|' + l2;
    if (key === lastLcd) return;
    lastLcd = key;
    const { g, w, h } = lcd;
    g.fillStyle = '#9fd18b'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#1d3a1a';
    g.font = '700 52px ui-monospace, Consolas, monospace';
    g.textAlign = 'left'; g.textBaseline = 'middle';
    g.fillText(l1, 16, 56);
    g.fillText(l2, 16, 138);
    lcd.tex.needsUpdate = true;
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (!running || !visible || document.hidden) { last = now; return; }
    const dt = Math.min(0.08, (now - last) / 1000);
    last = now;
    const t = now / 1000;

    // kích thước theo vùng chứa
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (cw && ch && (canvas.width !== Math.round(cw * renderer.getPixelRatio()) || canvas.height !== Math.round(ch * renderer.getPixelRatio()))) {
      renderer.setSize(cw, ch, false);
      camera.aspect = cw / ch;
      camera.updateProjectionMatrix();
    }

    const view = getView();
    const ok = !!view.connection?.ready;
    const tele = ok ? view.tele : null;
    const rule = getRule?.() || { onAt: 30, offAt: 28 };
    const ledR = !!tele?.ledR, ledG = !!tele?.ledG;
    const stripMode = tele?.ledArray ?? 0;
    const stripOn = stripMode === 1 || (stripMode === 2 && Math.floor(now / 500) % 2 === 0);
    const pumpSt = tele?.pump?.st || 'DUNG';
    const pumpRun = pumpSt === 'CHAY', pumpFault = pumpSt === 'LOI';
    const fanDuty = tele?.fanDuty ?? 0;
    const playing = (tele?.song ?? -1) >= 0;
    const temp = typeof tele?.t === 'number' ? tele.t : null;
    const rainPct = typeof tele?.rain === 'number' ? tele.rain : null;
    const raining = rainPct !== null && rainPct >= RAIN_WET;

    // nước trong bình
    water = pumpRun ? Math.max(12, water - dt * 2.5) : Math.min(82, water + dt * 0.8);
    setWater(water);

    // môi trường theo nhiệt độ: mát → xanh dịu, nóng → ấm cam; mất kết nối → xám
    if (!ok) bg.copy(bgOff);
    else if (temp === null) bg.copy(bgMid);
    else {
      const k = clamp01((temp - rule.offAt + 4) / (rule.onAt - rule.offAt + 8));
      if (k < 0.5) bg.copy(bgCool).lerp(bgMid, k * 2); else bg.copy(bgMid).lerp(bgHot, (k - 0.5) * 2);
    }
    if (raining) bg.multiplyScalar(0.86);
    scene.background.lerp(bg, 0.06);
    scene.fog.color.copy(scene.background);
    const heat = temp !== null && ok ? clamp01((temp - rule.offAt) / Math.max(1, rule.onAt - rule.offAt + 2)) : 0;
    M.glass.color.setRGB(lerp(0.81, 1, heat), lerp(0.93, 0.78, heat), lerp(0.9, 0.6, heat));
    M.glass.opacity = lerp(0.18, 0.3, heat);
    hemi.intensity = ok ? 1.05 : 0.7;
    sun.intensity = ok ? 2.1 : 1.3;

    // bơm + hạt nước + ống
    M.pipeOn.emissiveIntensity = pumpRun ? 0.6 + Math.sin(t * 8) * 0.15 : 0;
    for (const p of pipeMeshes) p.material = pumpRun ? M.pipeOn : M.pipe;
    M.pump.emissive.set(pumpFault ? '#b02a28' : pumpRun ? '#1b9a66' : '#000000');
    M.pump.emissiveIntensity = pumpFault ? 0.5 + Math.sin(t * 10) * 0.3 : pumpRun ? 0.35 : 0;
    pumpLamp.material.color.set(pumpFault ? '#ff4a43' : pumpRun ? '#3dff9f' : '#777');
    pumpLamp.material.emissive.set(pumpFault ? '#ff2a22' : pumpRun ? '#18e07f' : '#000');
    pumpGroup.rotation.z = pumpRun ? Math.sin(t * 60) * 0.004 : 0;
    dropMat.opacity = lerp(dropMat.opacity, pumpRun ? 0.9 : 0, 0.15);
    if (dropMat.opacity > 0.02) {
      for (let h = 0; h < heads.length; h++) {
        for (let k = 0; k < DROPS_PER; k++) {
          const i = h * DROPS_PER + k;
          dropT[i] = (dropT[i] + dt * (pumpRun ? 1.3 : 0.4)) % 1;
          const f = dropT[i];
          const spread = f * 0.35;
          dropPos[i * 3] = heads[h][0] + Math.sin(i * 12.9) * spread;
          dropPos[i * 3 + 1] = heads[h][1] - f * f * 1.02;
          dropPos[i * 3 + 2] = heads[h][2] + Math.cos(i * 7.7) * spread;
        }
      }
      dropGeo.attributes.position.needsUpdate = true;
    }

    // quạt: cánh quay theo duty, luồng gió thổi ra ngoài, cây đung đưa
    fanAngle += dt * fanDuty * 0.2;
    fanRotor.rotation.z = fanAngle;
    airMat.opacity = lerp(airMat.opacity, fanDuty > 0 ? 0.55 : 0, 0.12);
    if (airMat.opacity > 0.02) {
      for (let i = 0; i < AIR; i++) {
        airT[i] = (airT[i] + dt * (0.25 + fanDuty / 120)) % 1;
        airPos[i * 3] = W + 0.1 + airT[i] * 2.2;
        airPos[i * 3 + 1] = 1.35 + airOff[i * 2 + 1] * (1 + airT[i] * 0.6);
        airPos[i * 3 + 2] = airOff[i * 2] * (1 + airT[i] * 0.6);
      }
      airGeo.attributes.position.needsUpdate = true;
    }
    const sway = 0.02 + (fanDuty / 100) * 0.1;
    M.leaf.color.set(pumpRun ? '#23a867' : '#2f9e60');
    for (const g of plants) {
      g.rotation.z = Math.sin(t * (1.2 + fanDuty / 40) + g.userData.phase) * sway;
      g.rotation.x = Math.cos(t * 0.9 + g.userData.phase) * sway * 0.6;
    }

    // LED báo + dải LED
    ledRed.mat.emissiveIntensity = lerp(ledRed.mat.emissiveIntensity, ledR ? 2.4 : 0, 0.3);
    ledGreen.mat.emissiveIntensity = lerp(ledGreen.mat.emissiveIntensity, ledG ? 2.4 : 0, 0.3);
    ledRed.mat.color.set(ledR ? '#ff6a60' : '#3a4340');
    ledGreen.mat.color.set(ledG ? '#6bf09b' : '#3a4340');
    for (const s of stripMeshes) s.material.emissiveIntensity = lerp(s.material.emissiveIntensity, stripOn ? 2.2 : 0, 0.35);
    for (const l of stripLights) l.intensity = lerp(l.intensity, stripOn ? 9 : 0, 0.35);
    for (const g of stripGlows) g.material.opacity = lerp(g.material.opacity, stripOn ? 0.6 : 0, 0.35);

    // buzzer: sóng âm lan ra khi phát nhạc
    for (const w of waves) {
      const ph = ((t * 0.9 + w.userData.i / 3) % 1);
      w.material.opacity = playing ? (1 - ph) * 0.7 : 0;
      w.scale.setScalar(1 + ph * 3.2);
    }

    // mưa: hạt rơi quanh nhà kính, tấm cảm biến ướt, đèn module sáng
    rainMat.opacity = lerp(rainMat.opacity, raining ? 0.75 : 0, 0.08);
    if (rainMat.opacity > 0.02) {
      const speed = 1.6 + clamp01(((rainPct ?? 0) - RAIN_WET) / 70) * 1.6;
      for (let i = 0; i < RAIN_N; i++) {
        rainT[i] = (rainT[i] + dt * speed * 0.55) % 1;
        rainPos[i * 3] = rainXZ[i * 2];
        rainPos[i * 3 + 1] = 5.2 * (1 - rainT[i]) + 0.05;
        rainPos[i * 3 + 2] = rainXZ[i * 2 + 1] + 0.5;
      }
      rainGeo.attributes.position.needsUpdate = true;
    }
    rPlateMat.emissiveIntensity = lerp(rPlateMat.emissiveIntensity, raining ? 0.9 : rainPct !== null ? clamp01(rainPct / 100) * 0.35 : 0, 0.15);
    rLedMat.emissiveIntensity = lerp(rLedMat.emissiveIntensity, raining ? 2.2 : 0, 0.3);
    rLedMat.color.set(raining ? '#ff8a82' : '#3a4340');

    // nhãn số đo + LCD
    const tagText = temp !== null ? `${temp}°C · ${tele.h ?? '--'}%` : 'Chờ số đo';
    const tone = !ok ? '#9aa8a2' : tele?.code ? '#c73b37' : temp !== null && temp >= rule.onAt ? '#d9703a' : '#3a95b8';
    drawTag(tagText, tone);
    drawRainTag(!ok ? 'Mưa: --' : rainPct === null ? 'Chưa có cảm biến mưa' : raining ? `Đang mưa · ${Math.round(rainPct)}%` : `Trời khô · ${Math.round(rainPct)}%`, !ok || rainPct === null ? '#9aa8a2' : raining ? '#2f7fc0' : '#6aa57e');
    const hTxt = typeof tele?.h === 'number' ? Math.round(tele.h) : '--';
    const rainTxt = rainPct === null ? '-- ' : raining ? 'CO ' : 'KHO';
    drawLcd(temp !== null ? `T:${temp.toFixed(1)}C H:${hTxt}%` : 'Cho du lieu...', `Mua:${rainTxt} Bom:${pumpSt}`);

    // camera
    if (tween) {
      tween.k = Math.min(1, tween.k + dt / 0.75);
      const e = ease(tween.k);
      camera.position.lerpVectors(tween.from.p, tween.to.p, e);
      controls.target.lerpVectors(tween.from.t, tween.to.t, e);
      if (tween.k >= 1) tween = null;
    }
    controls.update();
    if (selected && selBox.visible) fitSelection();

    renderer.render(scene, camera);

    statClock += dt;
    if (statClock > 0.25) { statClock = 0; onStats?.({ water }); }
  }
  requestAnimationFrame(frame);

  // chỉ vẽ khi canvas đang nằm trong màn hình (tiết kiệm pin)
  const io = new IntersectionObserver((entries) => { visible = entries.some((e) => e.isIntersecting); });
  io.observe(canvas);

  return {
    setCam,
    select,
    pause() { running = false; },
    resume() { running = true; },
    get selected() { return selected; },
    dispose() {
      running = false;
      io.disconnect();
      controls.dispose();
      renderer.dispose();
    },
  };
}

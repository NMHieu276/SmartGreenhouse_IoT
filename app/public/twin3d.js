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
  fan: ['Quạt thông gió (MOTOR2)', 'Hai quạt đen đặt ở thành sau. Hai chân điều khiển qua IC cầu H 44950LITR (U3). Điều chỉnh tốc độ PWM 0–100% theo luật 30/28°C hoặc thủ công.'],
  board: ['Bo điều khiển trung tâm ESP32 + Uno R3', 'ESP32-DEVKITC-32E (U1) xử lý WiFi/MQTT/PWM/Web, kết hợp Uno R3 đọc DHT11 và cảm biến mưa, cùng màn hình LCD 16x2 I2C.'],
  lcd: ['Màn hình LCD 16x2 (I2C)', 'Hiển thị số đo ngay trên bo: dòng 1 là nhiệt độ và độ ẩm DHT11, dòng 2 là tình trạng mưa và máy bơm. Nối bus I2C chung với Uno R3, cập nhật mỗi giây.'],
  rain: ['Cảm biến mưa YL-83', 'Tấm cảm biến đặt trên mái trên bốn trụ đồng, tín hiệu tương tự đi vào Uno R3 (kênh ADC) rồi gửi sang ESP32 qua I2C. Giá trị càng cao thì tấm càng ướt; từ 30% trở lên tính là đang mưa.'],
  buzzer: ['Còi báo Buzzer', 'Điều khiển bằng PWM (LEDC), phát giai điệu hoặc cảnh báo không chặn.'],
  plant: ['Bình nước & ống tưới', 'Hũ trong có nắp kim loại chứa nước, bơm hút rồi đẩy qua ống mềm chạy dọc mặt trước, buộc vào thanh đồng. Mực nước và hạt nước nhỏ giọt là minh họa trực quan theo trạng thái chạy bơm thực tế.'],
};

export const CAMERAS = {
  iso: { pos: [6.6, 4.8, 8.2], target: [0, 1.2, 0] },
  front: { pos: [0, 2.8, 10.4], target: [0, 1.2, 0] },
  side: { pos: [12.2, 3.0, 0.6], target: [0, 1.3, 0] },
  top: { pos: [0.01, 11.2, 0.5], target: [0, 0, 0] },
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
    ground: new THREE.MeshStandardMaterial({ color: '#cfdccf', roughness: 1 }),
    desk: new THREE.MeshStandardMaterial({ color: '#f3f5f4', roughness: 0.55 }),
    frame: new THREE.MeshStandardMaterial({ color: '#d9dee0', roughness: 0.42, metalness: 0.25 }),
    frameDS: new THREE.MeshStandardMaterial({ color: '#d9dee0', roughness: 0.42, metalness: 0.25, side: THREE.DoubleSide }),
    steel: new THREE.MeshStandardMaterial({ color: '#b9c1c5', roughness: 0.35, metalness: 0.4 }),
    brass: new THREE.MeshStandardMaterial({ color: '#c8964a', roughness: 0.4, metalness: 0.45 }),
    rubber: new THREE.MeshStandardMaterial({ color: '#1a1b1d', roughness: 0.9 }),
    white: new THREE.MeshStandardMaterial({ color: '#f1f4f3', roughness: 0.45 }),
    pipe: new THREE.MeshStandardMaterial({ color: '#ecf1f2', roughness: 0.35 }),
    pipeOn: new THREE.MeshStandardMaterial({ color: '#8fd0f2', roughness: 0.3, emissive: '#1b78b0', emissiveIntensity: 0 }),
    pcb: new THREE.MeshStandardMaterial({ color: '#1d7a45', roughness: 0.5 }),
    pump: new THREE.MeshStandardMaterial({ color: '#b9c1c5', roughness: 0.4, metalness: 0.4, emissive: '#000', emissiveIntensity: 1 }),
    glass: new THREE.MeshPhysicalMaterial({ color: '#cfeee6', roughness: 0.05, transmission: 0, transparent: true, opacity: 0.2, side: THREE.DoubleSide, depthWrite: false }),
    glassEdge: new THREE.LineBasicMaterial({ color: '#7fb1c0', transparent: true, opacity: 0.6 }),
    acrylic: new THREE.MeshPhysicalMaterial({ color: '#dff3ee', roughness: 0.1, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false }),
    tank: new THREE.MeshPhysicalMaterial({ color: '#e3f2f7', roughness: 0.08, transparent: true, opacity: 0.26, side: THREE.DoubleSide, depthWrite: false }),
    water: new THREE.MeshStandardMaterial({ color: '#3a95cf', roughness: 0.15, transparent: true, opacity: 0.78 }),
    dark: new THREE.MeshStandardMaterial({ color: '#17181b', roughness: 0.6 }),
    fanBlade: new THREE.MeshStandardMaterial({ color: '#3c434a', roughness: 0.5, metalness: 0.2 }),
    sensor: new THREE.MeshStandardMaterial({ color: '#2d82b5', roughness: 0.5 }),
    stripOff: new THREE.MeshStandardMaterial({ color: '#e7ece9', roughness: 0.5, emissive: '#ffcf5a', emissiveIntensity: 0 }),
    hit: new THREE.MeshBasicMaterial({ visible: false }),
  };

  const pickables = [];
  const keyRoots = {};
  const mk = (geo, mat, { cast = true, receive = true } = {}) => {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = cast; m.receiveShadow = receive;
    return m;
  };
  const SEE_THROUGH = (m) => m === M.glass || m === M.tank || m === M.acrylic;
  function tag(obj, key, hitSize) {
    obj.userData.key = key;
    keyRoots[key] = obj;
    if (hitSize) {
      const h = new THREE.Mesh(new THREE.BoxGeometry(...hitSize), M.hit);
      obj.add(h);
      pickables.push(h);
    }
    obj.traverse((c) => { if (c.isMesh && !SEE_THROUGH(c.material)) pickables.push(c); });
  }
  const put = (parent, geo, mat, x, y, z, opt) => {
    const m = mk(geo, mat, opt);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  };
  const acrylic = (parent, sx, sy, sz, x, y, z) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), M.acrylic);
    m.position.set(x, y, z);
    m.renderOrder = 5;
    m.add(new THREE.LineSegments(new THREE.EdgesGeometry(m.geometry), M.glassEdge));
    parent.add(m);
    return m;
  };

  // ---------- bàn, chân đế, sàn đục lỗ ----------
  const W = 3, D = 2, H = 2.2, R = 2.62; // nửa rộng, nửa sâu, cao tường, cao nóc (mái dốc thấp)
  const FY = 0.4; // mặt tấm đế nhôm
  const ground = mk(new THREE.CircleGeometry(70, 64), M.ground, { cast: false });
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);
  const grid = new THREE.GridHelper(40, 40, '#b9cdbf', '#c6d8c9');
  grid.position.y = 0.005;
  grid.material.transparent = true; grid.material.opacity = 0.4;
  scene.add(grid);
  const slab = mk(new THREE.BoxGeometry(10.4, 0.12, 6.8), M.desk);
  slab.position.y = 0.06;
  scene.add(slab);

  const holes = canvasTexture(64, 64, (g, w, h) => {
    g.fillStyle = '#d8dcde'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#6f777b'; g.beginPath(); g.arc(w / 2, h / 2, 10, 0, 7); g.fill();
    g.fillStyle = '#eef1f2'; g.beginPath(); g.arc(w / 2 - 3, h / 2 - 3, 3.5, 0, 7); g.fill();
  });
  holes.tex.wrapS = holes.tex.wrapT = THREE.RepeatWrapping;
  holes.tex.repeat.set(24, 16);

  // ---------- khung nhôm & tấm acrylic ----------
  const house = new THREE.Group();
  scene.add(house);
  const fbox = (sx, sy, sz, x, y, z, mat = M.frame) => put(house, new THREE.BoxGeometry(sx, sy, sz), mat, x, y, z);
  const plate = put(house, new THREE.BoxGeometry(2 * W, 0.04, 2 * D), new THREE.MeshStandardMaterial({ map: holes.tex, roughness: 0.5, metalness: 0.4 }), 0, FY - 0.02, 0);
  plate.receiveShadow = true;
  for (const sz of [-1, 1]) fbox(2 * W + 0.12, 0.2, 0.12, 0, FY - 0.11, sz * D);
  for (const sx of [-1, 1]) fbox(0.12, 0.2, 2 * D - 0.12, sx * W, FY - 0.11, 0);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    put(house, new THREE.CylinderGeometry(0.08, 0.08, 0.07, 14), M.rubber, sx * (W - 0.1), 0.155, sz * (D - 0.1));
    fbox(0.12, H + 0.21, 0.12, sx * W, FY - 0.21 + (H + 0.21) / 2, sz * D); // cột nhôm
  }
  for (const sz of [-1, 1]) fbox(2 * W + 0.12, 0.08, 0.1, 0, FY + H - 0.04, sz * D);
  for (const sx of [-1, 1]) fbox(0.1, 0.08, 2 * D - 0.1, sx * W, FY + H - 0.04, 0);
  fbox(2 * W + 0.1, 0.06, 0.06, 0, FY + R, 0); // thanh nóc
  const roofLen = Math.hypot(D, R - H);
  const roofAng = Math.atan2(R - H, D);
  for (const x of [-W, W]) {
    for (const sz of [-1, 1]) {
      const rafter = fbox(0.06, 0.06, roofLen, x, FY + (H + R) / 2, sz * D / 2);
      rafter.rotation.x = sz * roofAng;
    }
  }
  // ke góc tam giác ở bốn góc đáy (như ảnh thật)
  const tri = new THREE.Shape();
  tri.moveTo(0, 0); tri.lineTo(0.42, 0); tri.lineTo(0, 0.42); tri.closePath();
  const triGeo = new THREE.ExtrudeGeometry(tri, { depth: 0.07, bevelEnabled: false });
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const b = mk(triGeo, M.frameDS);
    b.position.set(sx * (W - 0.06), FY, sz * (D - 0.06) - 0.035);
    b.scale.x = -sx;
    house.add(b);
  }
  // kính: 2 mặt dài, 2 đầu hồi tam giác, 2 mái dốc
  const glassGroup = new THREE.Group();
  house.add(glassGroup);
  for (const sz of [-1, 1]) {
    const p = new THREE.Mesh(new THREE.PlaneGeometry(2 * W, H), M.glass);
    p.position.set(0, FY + H / 2, sz * D);
    glassGroup.add(p);
  }
  const gable = new THREE.Shape();
  gable.moveTo(-D, 0); gable.lineTo(D, 0); gable.lineTo(0, R - H); gable.closePath();
  for (const sx of [-1, 1]) {
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(2 * D, H), M.glass);
    wall.rotation.y = Math.PI / 2;
    wall.position.set(sx * W, FY + H / 2, 0);
    glassGroup.add(wall);
    const gb = new THREE.Mesh(new THREE.ShapeGeometry(gable), M.glass);
    gb.rotation.y = Math.PI / 2;
    gb.position.set(sx * W, FY + H, 0);
    glassGroup.add(gb);
  }
  for (const sz of [-1, 1]) {
    const roof = new THREE.Mesh(new THREE.PlaneGeometry(2 * W, roofLen), M.glass);
    roof.rotation.x = -Math.PI / 2 + sz * roofAng;
    roof.position.set(0, FY + (H + R) / 2, sz * D / 2);
    glassGroup.add(roof);
  }
  glassGroup.renderOrder = 5;
  const roofY = (z) => FY + H + (R - H) * (1 - Math.abs(z) / D); // cao độ mặt mái tại z

  // ---------- 4 thanh đồng (cột đỡ) ----------
  const rods = new THREE.Group();
  scene.add(rods);
  for (const [x, z] of [[-1.5, 0.95], [-1.1, 0.45], [0.05, 0.95], [1.8, 0.6]]) {
    put(rods, new THREE.CylinderGeometry(0.035, 0.035, 1.6, 10), M.brass, x, FY + 0.8, z);
    put(rods, new THREE.CylinderGeometry(0.055, 0.055, 0.05, 10), M.brass, x, FY + 0.025, z);
  }

  // ---------- bình nước (hũ trong có nắp kim loại) ----------
  const tankGroup = new THREE.Group();
  tankGroup.position.set(-1.7, FY, -0.1);
  const tankShell = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 1.3, 32, 1, true), M.tank);
  tankShell.position.y = 0.65;
  tankShell.renderOrder = 6;
  const tankBottom = mk(new THREE.CylinderGeometry(0.42, 0.42, 0.04, 32), M.steel);
  tankBottom.position.y = 0.02;
  const tankLid = mk(new THREE.CylinderGeometry(0.45, 0.45, 0.14, 32), M.steel);
  tankLid.position.y = 1.36;
  const lidKnob = mk(new THREE.CylinderGeometry(0.16, 0.16, 0.05, 24), M.steel);
  lidKnob.position.y = 1.46;
  const waterMesh = mk(new THREE.CylinderGeometry(0.4, 0.4, 1.1, 32), M.water, { cast: false });
  waterMesh.renderOrder = 4;
  tankGroup.add(tankShell, tankBottom, tankLid, lidKnob, waterMesh);
  scene.add(tankGroup);
  tag(tankGroup, 'plant');
  let water = 76;
  const setWater = (pct) => {
    const f = Math.max(0.04, pct / 100);
    waterMesh.scale.y = f;
    waterMesh.position.y = 0.04 + (1.1 * f) / 2;
  };
  setWater(water);

  // ---------- bơm: đầu bơm trắng + động cơ DC ----------
  const pumpGroup = new THREE.Group();
  pumpGroup.position.set(-0.75, FY, -0.6);
  const pumpHead = mk(new THREE.CylinderGeometry(0.13, 0.13, 0.22, 24), M.white);
  pumpHead.rotation.z = Math.PI / 2; pumpHead.position.set(-0.22, 0.15, 0);
  const nipple = mk(new THREE.CylinderGeometry(0.045, 0.045, 0.14, 12), M.white);
  nipple.position.set(-0.22, 0.3, 0);
  const inlet = mk(new THREE.CylinderGeometry(0.04, 0.04, 0.1, 12), M.white);
  inlet.rotation.z = Math.PI / 2; inlet.position.set(-0.38, 0.15, 0);
  const pumpMotor = mk(new THREE.CylinderGeometry(0.13, 0.13, 0.34, 24), M.pump);
  pumpMotor.rotation.z = Math.PI / 2; pumpMotor.position.set(0.06, 0.15, 0);
  const pumpFoot = mk(new THREE.BoxGeometry(0.62, 0.04, 0.2), M.dark);
  pumpFoot.position.set(-0.04, 0.02, 0);
  const pumpLamp = mk(new THREE.SphereGeometry(0.04, 12, 8), new THREE.MeshStandardMaterial({ color: '#777', emissive: '#000' }), { cast: false });
  pumpLamp.position.set(0.1, 0.3, 0);
  pumpGroup.add(pumpHead, nipple, inlet, pumpMotor, pumpFoot, pumpLamp);
  scene.add(pumpGroup);
  tag(pumpGroup, 'pump', [0.85, 0.5, 0.45]);
  pumpGroup.children[pumpGroup.children.length - 1].position.set(-0.05, 0.2, 0);

  // ---------- ống tưới (hút từ bình, đẩy dọc mặt trước, buộc vào thanh đồng) ----------
  const pipes = new THREE.Group();
  scene.add(pipes);
  const pipeMeshes = [];
  const hose = (pts, r) => {
    const curve = new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p)), false, 'catmullrom', 0.3);
    const m = mk(new THREE.TubeGeometry(curve, pts.length * 10, r, 8, false), M.pipe, { receive: false });
    pipes.add(m);
    pipeMeshes.push(m);
  };
  hose([[-1.3, FY + 0.17, -0.22], [-1.2, FY + 0.15, -0.45], [-1.09, FY + 0.15, -0.6]], 0.04);
  hose([
    [-0.97, FY + 0.38, -0.6], [-0.97, FY + 0.78, -0.5], [-0.75, FY + 1.0, 0.0], [-0.2, FY + 0.9, 0.5],
    [0.6, FY + 0.84, 0.6], [1.3, FY + 0.83, 0.6], [1.78, FY + 0.8, 0.6], [1.84, FY + 0.45, 0.62], [1.84, FY + 0.16, 0.62],
  ], 0.045);
  tag(pipes, 'plant');
  const heads = [-0.1, 0.6, 1.2, 1.78].map((x) => [x, FY + 0.78, 0.6]); // điểm nhỏ giọt dọc ống
  const FALL = 0.74;

  // hạt nước: mỗi điểm có 14 hạt rơi xuống tấm đế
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

  // ---------- hai quạt đen ở thành sau ----------
  const FAN_Y = FY + 0.55, FAN_Z = -1.62, FAN_X = [-0.2, 0.36];
  const fanGroup = new THREE.Group();
  fanGroup.position.set(0, FAN_Y, FAN_Z);
  const fanRotors = [];
  for (const fx of FAN_X) {
    const f = new THREE.Group();
    f.position.x = fx;
    f.add(mk(new THREE.BoxGeometry(0.5, 0.5, 0.14), M.dark));
    const inner = mk(new THREE.CylinderGeometry(0.225, 0.225, 0.15, 28), new THREE.MeshStandardMaterial({ color: '#0b0c0e', roughness: 0.95 }), { cast: false });
    inner.rotation.x = Math.PI / 2;
    f.add(inner);
    const rotor = new THREE.Group();
    rotor.position.z = 0.05;
    const hub = mk(new THREE.CylinderGeometry(0.07, 0.07, 0.1, 16), M.fanBlade);
    hub.rotation.x = Math.PI / 2;
    rotor.add(hub);
    for (let i = 0; i < 7; i++) {
      const blade = mk(new THREE.BoxGeometry(0.17, 0.085, 0.012), M.fanBlade, { cast: false });
      blade.position.x = 0.14;
      blade.rotation.x = 0.55;
      const arm = new THREE.Group();
      arm.rotation.z = (i * Math.PI * 2) / 7;
      arm.add(blade);
      rotor.add(arm);
    }
    f.add(rotor);
    fanRotors.push(rotor);
    fanGroup.add(f);
  }
  scene.add(fanGroup);
  tag(fanGroup, 'fan', [1.2, 0.6, 0.3]);
  // dây quạt (đỏ/đen) xuống mặt đế
  for (const [c, dx] of [['#c4352f', 0.03], ['#151515', -0.03]]) {
    const w = mk(new THREE.CylinderGeometry(0.012, 0.012, 0.5, 6), new THREE.MeshStandardMaterial({ color: c, roughness: 0.7 }), { cast: false });
    w.position.set(FAN_X[1] + 0.3 + dx, FAN_Y - 0.3, FAN_Z - 0.02);
    scene.add(w);
  }

  // luồng gió thổi ra phía sau
  const AIR = 40;
  const airPos = new Float32Array(AIR * 3);
  const airT = new Float32Array(AIR);
  const airOff = new Float32Array(AIR * 2);
  for (let i = 0; i < AIR; i++) { airT[i] = Math.random(); airOff[i * 2] = (Math.random() - 0.5) * 0.4; airOff[i * 2 + 1] = (Math.random() - 0.5) * 0.4; }
  const airGeo = new THREE.BufferGeometry();
  airGeo.setAttribute('position', new THREE.BufferAttribute(airPos, 3));
  const airMat = new THREE.PointsMaterial({ color: '#ffffff', size: 0.07, transparent: true, opacity: 0, depthWrite: false });
  const air = new THREE.Points(airGeo, airMat);
  air.frustumCulled = false;
  scene.add(air);

  // ---------- bo mạch (PCB xanh + Uno + ESP32 + LCD) trong khung acrylic ----------
  const boardGroup = new THREE.Group();
  boardGroup.position.set(1.8, FY, -0.7);
  acrylic(boardGroup, 1.75, 1.6, 0.03, 0, 0.8, -0.88);
  acrylic(boardGroup, 0.03, 1.6, 1.8, -0.88, 0.8, 0);
  acrylic(boardGroup, 0.03, 1.6, 1.8, 0.88, 0.8, 0);
  acrylic(boardGroup, 1.75, 0.03, 1.8, 0, 0.7, 0);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) put(boardGroup, new THREE.CylinderGeometry(0.03, 0.03, 0.2, 8), M.brass, sx * 0.6, 0.82, sz * 0.4);
  const pcbGroup = new THREE.Group();
  pcbGroup.position.set(0, 1.02, 0);
  pcbGroup.rotation.x = 0.3; // nghiêng về phía người xem cho dễ đọc LCD
  boardGroup.add(pcbGroup);
  put(pcbGroup, new THREE.BoxGeometry(1.5, 0.04, 1.06), M.pcb, 0, 0, 0);
  // Uno (xanh) + ESP32 (đen, hộp kim loại)
  put(pcbGroup, new THREE.BoxGeometry(0.86, 0.04, 0.58), new THREE.MeshStandardMaterial({ color: '#2a79b8', roughness: 0.5 }), -0.1, 0.045, 0.2);
  put(pcbGroup, new THREE.BoxGeometry(0.5, 0.03, 0.26), M.dark, 0.0, 0.09, 0.2);
  put(pcbGroup, new THREE.BoxGeometry(0.26, 0.04, 0.18), M.steel, -0.08, 0.115, 0.2);
  put(pcbGroup, new THREE.BoxGeometry(0.1, 0.05, 0.2), new THREE.MeshStandardMaterial({ color: '#e8ecef', roughness: 0.4 }), -0.5, 0.075, 0.2);
  // khối đấu dây vặn vít (xanh lá) dọc mép trước và mép trái
  const termMat = new THREE.MeshStandardMaterial({ color: '#2fae4a', roughness: 0.5 });
  for (let i = 0; i < 5; i++) put(pcbGroup, new THREE.BoxGeometry(0.16, 0.1, 0.12), termMat, -0.58 + i * 0.22, 0.07, 0.46);
  for (let i = 0; i < 3; i++) put(pcbGroup, new THREE.BoxGeometry(0.12, 0.1, 0.16), termMat, -0.7, 0.07, -0.05 + i * 0.22);
  put(pcbGroup, new THREE.CylinderGeometry(0.05, 0.05, 0.12, 14), M.steel, 0.62, 0.08, 0.2);
  // LCD 16x2 nằm trên bo (chữ đọc xuôi từ phía trước)
  const lcd = canvasTexture(512, 192, () => {});
  const lcdBezel = put(pcbGroup, new THREE.BoxGeometry(0.84, 0.035, 0.4), M.dark, 0.2, 0.06, -0.3, { cast: false });
  const lcdMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.72, 0.27), new THREE.MeshBasicMaterial({ map: lcd.tex }));
  lcdMesh.rotation.x = -Math.PI / 2;
  lcdMesh.position.set(0.2, 0.082, -0.3);
  pcbGroup.add(lcdMesh);
  const mkLed = (color, x, z) => {
    const mat = new THREE.MeshStandardMaterial({ color: '#3a4340', emissive: color, emissiveIntensity: 0 });
    const m = mk(new THREE.SphereGeometry(0.045, 16, 12), mat, { cast: false });
    m.position.set(x, 0.07, z);
    pcbGroup.add(m);
    return { mat, mesh: m, color: new THREE.Color(color) };
  };
  const ledRed = mkLed('#ff3b30', -0.62, -0.42);
  const ledGreen = mkLed('#2fd567', -0.46, -0.42);
  const buzzer = mk(new THREE.CylinderGeometry(0.07, 0.07, 0.09, 20), new THREE.MeshStandardMaterial({ color: '#17191c', roughness: 0.5 }), { cast: false });
  buzzer.position.set(0.64, 0.08, -0.05);
  pcbGroup.add(buzzer);
  scene.add(boardGroup);
  tag(boardGroup, 'board');
  // LED và buzzer là bộ phận riêng để bấm chọn
  keyRoots.ledR = ledRed.mesh; keyRoots.ledG = ledGreen.mesh; keyRoots.buzzer = buzzer;
  keyRoots.lcd = lcdBezel; lcdBezel.userData.key = 'lcd'; lcdMesh.userData.key = 'lcd';
  pickables.push(lcdBezel, lcdMesh);
  for (const [k, o] of [['ledR', ledRed.mesh], ['ledG', ledGreen.mesh], ['buzzer', buzzer]]) {
    o.userData.key = k;
    const h = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6), M.hit);
    h.userData.key = k;
    o.add(h);
    pickables.push(o, h);
  }
  const waves = [0, 1, 2].map((i) => {
    const w = new THREE.Mesh(new THREE.RingGeometry(0.1, 0.12, 32), new THREE.MeshBasicMaterial({ color: '#2f9e72', transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
    w.rotation.x = -Math.PI / 2;
    w.position.set(0.64, 0.12, -0.05);
    pcbGroup.add(w);
    w.userData.i = i;
    return w;
  });

  // ---------- cảm biến DHT11 trên tấm acrylic đứng + nhãn số đo ----------
  const sensorGroup = new THREE.Group();
  sensorGroup.position.set(0.7, FY, 0.1);
  acrylic(sensorGroup, 0.42, 1.8, 0.03, 0, 0.9, 0);
  const sBoard = mk(new THREE.BoxGeometry(0.26, 0.36, 0.02), new THREE.MeshStandardMaterial({ color: '#1f6fb5', roughness: 0.5 }));
  sBoard.position.set(0, 1.62, 0.03);
  const sBody = mk(new THREE.BoxGeometry(0.2, 0.26, 0.1), M.sensor);
  sBody.position.set(0, 1.66, 0.09);
  sensorGroup.add(sBoard, sBody);
  for (let i = 0; i < 5; i++) {
    const slot = mk(new THREE.BoxGeometry(0.14, 0.012, 0.012), new THREE.MeshStandardMaterial({ color: '#0e3955', roughness: 0.9 }), { cast: false });
    slot.position.set(0, 1.58 + i * 0.045, 0.145);
    sensorGroup.add(slot);
  }
  const sLed = mk(new THREE.SphereGeometry(0.02, 10, 8), new THREE.MeshStandardMaterial({ color: '#7dff9c', emissive: '#18e07f', emissiveIntensity: 1.2 }), { cast: false });
  sLed.position.set(0.09, 1.48, 0.05);
  sensorGroup.add(sLed);
  const tagTex = canvasTexture(320, 110, () => {});
  const tagSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tagTex.tex, depthTest: false, transparent: true }));
  tagSprite.scale.set(1.5, 0.52, 1);
  tagSprite.position.set(0, 2.25, 0);
  tagSprite.renderOrder = 20;
  sensorGroup.add(tagSprite);
  scene.add(sensorGroup);
  tag(sensorGroup, 'sensor', [0.5, 0.6, 0.35]);
  sensorGroup.children[sensorGroup.children.length - 1].position.y = 1.62;

  // ---------- cảm biến mưa YL-83 trên mái (4 trụ đồng) + mưa rơi ----------
  const RAIN_WET = 30; // % ướt từ ngưỡng này trở lên tính là đang mưa
  const rainGroup = new THREE.Group();
  rainGroup.position.set(1.8, roofY(0.6) - 0.02, 0.6);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) put(rainGroup, new THREE.CylinderGeometry(0.022, 0.022, 0.26, 8), M.brass, sx * 0.22, 0.13, sz * 0.15);
  const rPlateTex = canvasTexture(256, 180, (g, w, h) => {
    g.fillStyle = '#8c4a2b'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#e3a073'; g.lineWidth = 7; g.lineCap = 'round';
    for (let i = 0; i < 9; i++) {
      const y = 18 + i * 18;
      g.beginPath();
      if (i % 2 === 0) { g.moveTo(14, y); g.lineTo(w - 40, y); g.moveTo(w - 40, y); g.lineTo(w - 40, y + 18); }
      else { g.moveTo(w - 14, y); g.lineTo(40, y); }
      g.stroke();
    }
  });
  const rPlateMat = new THREE.MeshStandardMaterial({ map: rPlateTex.tex, roughness: 0.55, emissive: '#2b6fb0', emissiveIntensity: 0 });
  const rPlate = put(rainGroup, new THREE.BoxGeometry(0.52, 0.025, 0.37), rPlateMat, 0, 0.27, 0);
  const rModule = put(rainGroup, new THREE.BoxGeometry(0.3, 0.04, 0.2), new THREE.MeshStandardMaterial({ color: '#1d4f91', roughness: 0.5 }), -0.52, 0.04, 0.05);
  const rLedMat = new THREE.MeshStandardMaterial({ color: '#3a4340', emissive: '#ff3b30', emissiveIntensity: 0 });
  put(rainGroup, new THREE.SphereGeometry(0.025, 12, 8), rLedMat, -0.45, 0.08, 0.1, { cast: false });
  put(rainGroup, new THREE.BoxGeometry(0.08, 0.05, 0.08), M.dark, -0.58, 0.08, 0.05);
  const rainTagTex = canvasTexture(320, 110, () => {});
  const rainTag = new THREE.Sprite(new THREE.SpriteMaterial({ map: rainTagTex.tex, depthTest: false, transparent: true }));
  rainTag.scale.set(0.95, 0.33, 1);
  rainTag.position.set(0, 0.85, 0);
  rainTag.renderOrder = 20;
  rainGroup.add(rainTag);
  scene.add(rainGroup);
  tag(rainGroup, 'rain', [1.3, 0.45, 0.5]);
  rainGroup.children[rainGroup.children.length - 1].position.set(-0.2, 0.2, 0);
  void rPlate; void rModule;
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
  const stripY = roofY(0.55) - 0.1;
  for (const sz of [-1, 1]) {
    const s = mk(new THREE.BoxGeometry(3.6, 0.05, 0.1), M.stripOff.clone(), { cast: false });
    s.position.set(-0.3, stripY, sz * 0.55);
    stripGroup.add(s);
    stripMeshes.push(s);
    // dây vàng chạy dọc mép dải đèn
    const wire = mk(new THREE.CylinderGeometry(0.01, 0.01, 3.6, 6), new THREE.MeshStandardMaterial({ color: '#e9b44c', roughness: 0.7 }), { cast: false });
    wire.rotation.z = Math.PI / 2;
    wire.position.set(-0.3, stripY + 0.04, sz * 0.55 + 0.08);
    stripGroup.add(wire);
  }
  scene.add(stripGroup);
  tag(stripGroup, 'strip', null);
  const glowTex = glowTexture();
  const stripLights = [];
  const stripGlows = [];
  for (const sz of [-1, 1]) {
    const l = new THREE.PointLight('#ffd681', 0, 7, 1.6);
    l.position.set(-0.3, stripY - 0.2, sz * 0.55);
    scene.add(l);
    stripLights.push(l);
    for (const x of [-1.6, -0.3, 1.0]) {
      const g = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: '#ffd681', transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
      g.scale.set(1.6, 1.6, 1);
      g.position.set(x, stripY - 0.05, sz * 0.55);
      scene.add(g);
      stripGlows.push(g);
    }
  }
  // vùng bấm rộng cho dải LED
  const stripHit = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.5, 1.5), M.hit);
  stripHit.position.set(-0.3, stripY, 0);
  stripHit.userData.key = 'strip';
  stripGroup.add(stripHit);
  pickables.push(stripHit);

  // ---------- nguồn adapter đen đặt ngoài bàn + dây cấp điện ----------
  const adapter = put(scene, new THREE.BoxGeometry(1.15, 0.24, 0.6), M.dark, 4.05, 0.24, 0.9);
  adapter.rotation.y = 0.12;
  put(scene, new THREE.BoxGeometry(0.5, 0.01, 0.12), M.steel, 4.05, 0.365, 0.9, { cast: false }).rotation.y = 0.12;
  const pwr = new THREE.CatmullRomCurve3([[3.45, 0.2, 0.85], [3.3, 0.16, 1.25], [3.15, 0.15, 1.0], [3.07, FY + 0.15, 0.7]].map((p) => new THREE.Vector3(...p)));
  scene.add(mk(new THREE.TubeGeometry(pwr, 24, 0.03, 8), M.dark, { receive: false }));

  // ---------- chọn bộ phận ----------
  const selBox = new THREE.Box3Helper(new THREE.Box3(), '#1f9d6a');
  selBox.visible = false;
  selBox.material.depthTest = false;
  selBox.renderOrder = 30;
  scene.add(selBox);
  let selected = '';
  const rootsOf = (key) => (key === 'plant' ? [tankGroup, pipes] : keyRoots[key] ? [keyRoots[key]] : []);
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
    g.fillStyle = '#c3d64a'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#2b360d';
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
          const spread = f * 0.1;
          dropPos[i * 3] = heads[h][0] + Math.sin(i * 12.9) * spread;
          dropPos[i * 3 + 1] = heads[h][1] - f * f * FALL;
          dropPos[i * 3 + 2] = heads[h][2] + Math.cos(i * 7.7) * spread;
        }
      }
      dropGeo.attributes.position.needsUpdate = true;
    }

    // quạt: cánh quay theo duty, luồng gió thổi ra ngoài, cây đung đưa
    fanAngle += dt * fanDuty * 0.25;
    for (const r of fanRotors) r.rotation.z = fanAngle;
    airMat.opacity = lerp(airMat.opacity, fanDuty > 0 ? 0.55 : 0, 0.12);
    if (airMat.opacity > 0.02) {
      for (let i = 0; i < AIR; i++) {
        airT[i] = (airT[i] + dt * (0.25 + fanDuty / 120)) % 1;
        airPos[i * 3] = FAN_X[i % 2] + airOff[i * 2] * (1 + airT[i] * 1.2);
        airPos[i * 3 + 1] = FAN_Y + airOff[i * 2 + 1] * (1 + airT[i] * 1.2);
        airPos[i * 3 + 2] = FAN_Z - 0.12 - airT[i] * 2.4;
      }
      airGeo.attributes.position.needsUpdate = true;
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

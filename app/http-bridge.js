// WiFi HTTP Bridge: kết nối trực tiếp tới ESP32 qua IP LAN / AP (vd: http://192.168.4.1 hoặc http://nhakinh.local)
// Không cần MQTT broker hay USB, chỉ cần PC và ESP32 cùng mạng WiFi.

const CTRL_KEYS = new Set(['cmd', 'duty', 'lim', 'cd', 'hz', 'kick']);

export function normalizeHttpBase(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('Thieu dia chi IP / URL cua ESP32');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  const u = new URL(s);
  return `${u.protocol}//${u.host}`;
}

export function normalizeEspState(raw, devName = 'esp32-http', seq = 1) {
  const fsm = raw?.fsm || {};
  const st = typeof fsm.st === 'string' ? fsm.st : ['DUNG', 'CHAY', 'LOI'][fsm.st] || (raw?.pump ? 'CHAY' : 'DUNG');
  return {
    dev: devName,
    boot: raw?.log?.boot ?? 1,
    seq,
    valid: raw?.t !== null && raw?.t !== undefined && !(raw?.code > 0),
    t: raw?.t ?? null,
    h: raw?.h ?? null,
    code: raw?.code ?? 0,
    src: 'http',
    ledR: raw?.ledR ? 1 : 0,
    ledG: raw?.ledG ? 1 : 0,
    ledArray: Number(raw?.ledArray ?? 0),
    fanDuty: Number(raw?.fanDuty ?? 0),
    auto: raw?.auto ? 1 : 0,
    th: Number(raw?.th ?? 30),
    song: Number(raw?.song ?? -1),
    pump: {
      st,
      duty: Number(fsm.duty ?? 60),
      out: Number(fsm.out ?? (st === 'CHAY' ? (fsm.duty ?? 60) : 0)),
      lim: Number(fsm.lim ?? 15),
      cd: Number(fsm.cd ?? 10),
      hold: Number(fsm.hold ?? 0),
      el: Math.floor(Number(fsm.el ?? 0) / (fsm.el > 1000 ? 1000 : 1)),
      cool: Math.ceil(Number(fsm.cool ?? 0) / (fsm.cool > 1000 ? 1000 : 1)),
      msg: fsm.msg || `HTTP ${raw?.ip || ''}`.trim(),
    },
    lock: raw?.lock ? 1 : 0,
    fan: { by: 'manual', lease: 0 },
    ip: raw?.ip || null,
  };
}

export function createHttpBridge({ onMessage, onStatus } = {}) {
  let timer = null;
  let seq = 0;
  let state = {
    connected: false,
    connecting: false,
    url: '',
    dev: 'esp32-http',
    error: null,
    rxCount: 0,
    txCount: 0,
    lastRxAt: 0,
  };

  function emitStatus() {
    onStatus?.({ ...state });
  }

  async function pollOnce() {
    if (!state.url) return;
    try {
      const res = await fetch(`${state.url}/api/state`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.json();
      const wasConnected = state.connected;
      state.connected = true;
      state.connecting = false;
      state.error = null;
      state.rxCount++;
      state.lastRxAt = Date.now();
      if (!wasConnected) {
        emitStatus();
        onMessage?.({ kind: 'status', dev: state.dev, data: 'online', via: 'http' });
      }
      onMessage?.({ kind: 'telemetry', dev: state.dev, data: normalizeEspState(raw, state.dev, ++seq), via: 'http' });
    } catch (err) {
      const wasConnected = state.connected;
      state.connected = false;
      state.connecting = false;
      state.error = err.name === 'TimeoutError' ? 'Qua han phan hoi HTTP (2.5s)' : err.message;
      emitStatus();
      if (wasConnected) {
        onMessage?.({ kind: 'status', dev: state.dev, data: 'offline', via: 'http' });
      }
    }
  }

  function disconnect() {
    if (timer) { clearInterval(timer); timer = null; }
    const wasConnected = state.connected;
    const prevDev = state.dev;
    state.connected = false;
    state.connecting = false;
    state.error = null;
    emitStatus();
    if (wasConnected && prevDev) {
      onMessage?.({ kind: 'status', dev: prevDev, data: 'offline', via: 'http' });
    }
  }

  function connect({ url, dev = 'esp32-http', intervalMs = 2000 } = {}) {
    const baseUrl = normalizeHttpBase(url);
    disconnect();
    seq = 0;
    state = {
      connected: false,
      connecting: true,
      url: baseUrl,
      dev: dev || 'esp32-http',
      error: null,
      rxCount: 0,
      txCount: 0,
      lastRxAt: 0,
    };
    emitStatus();
    pollOnce();
    timer = setInterval(pollOnce, Math.max(1000, Number(intervalMs) || 2000));
    timer.unref?.();
    return { ...state };
  }

  async function sendCommand(payloadObj) {
    if (!state.url || (!state.connected && !state.connecting)) {
      throw new Error('Chua ket noi WiFi HTTP toi ESP32');
    }
    const obj = typeof payloadObj === 'string' ? JSON.parse(payloadObj) : { ...payloadObj };
    const cmdId = obj.cmd_id;
    const setParams = new URLSearchParams();
    const ctrlParams = new URLSearchParams();

    for (const [k, v] of Object.entries(obj)) {
      if (['cmd_id', 'src', 'lease'].includes(k) || v === undefined || v === null) continue;
      if (CTRL_KEYS.has(k)) ctrlParams.set(k, String(v));
      else setParams.set(k, String(v));
    }

    let lastJson = null;
    if ([...setParams].length > 0) {
      const r = await fetch(`${state.url}/api/set?${setParams}`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      lastJson = await r.json().catch(() => null);
    }
    if ([...ctrlParams].length > 0) {
      const r = await fetch(`${state.url}/api/ctrl?${ctrlParams}`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      lastJson = await r.json().catch(() => null);
    }

    state.txCount++;
    if (lastJson) {
      onMessage?.({ kind: 'telemetry', dev: state.dev, data: normalizeEspState(lastJson, state.dev, ++seq), via: 'http' });
    }
    if (cmdId) {
      onMessage?.({
        kind: 'ack',
        dev: state.dev,
        via: 'http',
        data: { cmd_id: cmdId, status: 'applied', reason: 'HTTP OK' },
      });
    }
    return true;
  }

  return {
    getState: () => ({ ...state }),
    isDeviceConnected: (name) => state.connected && state.dev === name,
    connect,
    disconnect,
    sendCommand,
  };
}

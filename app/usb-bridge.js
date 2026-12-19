// USB Serial Bridge cho Windows (COMx) / Linux / macOS:
// Kết nối trực tiếp tới ESP32 / Farm House qua cáp USB không cần WiFi hay MQTT ngoài.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PS_HELPER = path.join(DIR, 'tools', 'serial-helper.ps1');

export function listSerialPorts() {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_HELPER, '-Action', 'list'],
        { timeout: 4000 },
        (err, stdout) => {
          if (err) return resolve([]);
          try {
            const list = JSON.parse(stdout.trim() || '[]');
            resolve(Array.isArray(list) ? list : []);
          } catch {
            resolve([]);
          }
        }
      );
      return;
    }
    try {
      const entries = fs.readdirSync('/dev')
        .filter((f) => /^(ttyUSB|ttyACM|cu\.usb|cu\.SLAB|cu\.wch)/.test(f))
        .map((f) => `/dev/${f}`)
        .sort();
      resolve(entries);
    } catch {
      resolve([]);
    }
  });
}

// Bộ phân tích dòng Serial: hỗ trợ cả giao thức JSON (@TELE/@EVT/@ACK) lẫn log cũ của Farm House / Uno / TH02
export function parseSerialLine(rawLine, defaultDev = 'esp32-usb') {
  const line = String(rawLine ?? '').trim();
  if (!line || line.startsWith('@USB_OPEN ')) return null;

  const tryJson = (text) => {
    try { return JSON.parse(text); } catch { return null; }
  };

  if (line.startsWith('@TELE ')) {
    const data = tryJson(line.slice(6));
    if (data && typeof data === 'object') {
      return { kind: 'telemetry', dev: data.dev || defaultDev, data };
    }
  }
  if (line.startsWith('@EVT ')) {
    const data = tryJson(line.slice(5));
    if (data && typeof data === 'object') {
      return { kind: 'event', dev: defaultDev, data };
    }
  }
  if (line.startsWith('@ACK ')) {
    const data = tryJson(line.slice(5));
    if (data && typeof data === 'object') {
      return { kind: 'ack', dev: defaultDev, data };
    }
  }

  if (line.startsWith('{') && line.endsWith('}')) {
    const data = tryJson(line);
    if (data && typeof data === 'object') {
      if ('cmd_id' in data && 'status' in data) return { kind: 'ack', dev: data.dev || defaultDev, data };
      if ('lv' in data && 'msg' in data) return { kind: 'event', dev: data.dev || defaultDev, data };
      if ('t' in data || 'h' in data || 'pump' in data) return { kind: 'telemetry', dev: data.dev || defaultDev, data };
    }
  }

  // Hỗ trợ firmware cũ GreenHouse_IoT-main / vidu3:
  // "boot#1 +2000ms raw_t=285 raw_h=650 t=28.5C h=65.0% valid=1"
  const legacySample = line.match(/boot#(\d+)\s+\+(\d+)ms\s+raw_t=(-?\d+)\s+raw_h=(-?\d+)\s+t=([-\d.]+)C\s+h=([-\d.]+)%\s+valid=(\d)/i);
  if (legacySample) {
    const valid = legacySample[7] === '1';
    return {
      kind: 'telemetry',
      dev: defaultDev,
      data: {
        dev: defaultDev,
        boot: Number(legacySample[1]),
        up_ms: Number(legacySample[2]),
        t: valid ? Number(legacySample[5]) : null,
        h: valid ? Number(legacySample[6]) : null,
        valid,
        code: valid ? 0 : 2,
        src: 'usb-legacy',
        pump: { st: 'DUNG', duty: 60, out: 0, lim: 15, cd: 10 },
      },
    };
  }

  // Hỗ trợ log Uno DHT11: "T:28.5,H:65"
  const unoLine = line.match(/^T:\s*([-\d.]+)\s*,\s*H:\s*([-\d.]+)$/i);
  if (unoLine) {
    return {
      kind: 'telemetry',
      dev: defaultDev,
      data: {
        dev: defaultDev,
        t: Number(unoLine[1]),
        h: Number(unoLine[2]),
        valid: true,
        code: 0,
        src: 'usb-uno',
        pump: { st: 'DUNG', duty: 60, out: 0, lim: 15, cd: 10 },
      },
    };
  }

  // Hỗ trợ log sự kiện cũ: "[I] boot#1 +1.200s ..."
  const legacyEvt = line.match(/^\[(B|I|W|E)\]\s+boot#(\d+)\s+\+([\d.]+)s\s+(.+)$/);
  if (legacyEvt) {
    return {
      kind: 'event',
      dev: defaultDev,
      data: {
        lv: legacyEvt[1],
        boot: Number(legacyEvt[2]),
        ms: Math.round(Number(legacyEvt[3]) * 1000),
        msg: legacyEvt[4],
      },
    };
  }

  return { kind: 'raw', dev: defaultDev, line };
}

export function createUsbBridge({ onMessage, onStatus, onRaw } = {}) {
  let proc = null;
  let state = {
    connected: false,
    connecting: false,
    port: null,
    baud: 115200,
    dev: 'esp32-01',
    error: null,
    rxCount: 0,
    txCount: 0,
    lastRxAt: 0,
  };

  function emitStatus() {
    onStatus?.({ ...state });
  }

  function disconnect() {
    if (proc) {
      try { proc.stdin.end(); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
      proc = null;
    }
    const prevDev = state.dev;
    const wasConnected = state.connected;
    state.connected = false;
    state.connecting = false;
    emitStatus();
    if (wasConnected && prevDev) {
      onMessage?.({ kind: 'status', dev: prevDev, data: 'offline', via: 'usb' });
    }
  }

  function connect({ port, baud = 115200, dev = 'esp32-01' } = {}) {
    if (!port) throw new Error('Chua chon cong COM');
    disconnect();
    state = {
      connected: false,
      connecting: true,
      port,
      baud: Number(baud) || 115200,
      dev: dev || 'esp32-01',
      error: null,
      rxCount: 0,
      txCount: 0,
      lastRxAt: 0,
    };
    emitStatus();

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_HELPER, '-Action', 'bridge', '-Port', port, '-Baud', String(state.baud)],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    proc = child;

    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (line.startsWith('@USB_OPEN ')) {
          state.connected = true;
          state.connecting = false;
          emitStatus();
          onMessage?.({ kind: 'status', dev: state.dev, data: 'online', via: 'usb' });
          // Yêu cầu ESP32 gửi telemetry ngay lập tức
          try { child.stdin.write('{"ping":1}\n'); } catch {}
          continue;
        }
        state.rxCount++;
        state.lastRxAt = Date.now();
        onRaw?.({ ts: state.lastRxAt, dir: 'rx', line });
        const parsed = parseSerialLine(line, state.dev);
        if (parsed && parsed.kind !== 'raw') {
          if (parsed.kind === 'telemetry' && parsed.dev && parsed.dev !== state.dev) {
            state.dev = parsed.dev;
            onMessage?.({ kind: 'status', dev: state.dev, data: 'online', via: 'usb' });
          }
          onMessage?.({ ...parsed, via: 'usb' });
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        state.error = msg;
        emitStatus();
        onRaw?.({ ts: Date.now(), dir: 'err', line: msg });
      }
    });

    child.on('close', (code) => {
      if (proc !== child) return;
      proc = null;
      const wasUp = state.connected;
      state.connected = false;
      state.connecting = false;
      if (code && !state.error) state.error = `Cong ${state.port} da dong (code ${code})`;
      emitStatus();
      if (wasUp) onMessage?.({ kind: 'status', dev: state.dev, data: 'offline', via: 'usb' });
    });

    return { ...state };
  }

  function send(payload) {
    if (!proc || !state.connected) return false;
    const line = typeof payload === 'string' ? payload.trim() : JSON.stringify(payload);
    proc.stdin.write(line + '\n');
    state.txCount++;
    onRaw?.({ ts: Date.now(), dir: 'tx', line });
    return true;
  }

  return {
    getState: () => ({ ...state }),
    isDeviceConnected: (name) => state.connected && state.dev === name,
    connect,
    disconnect,
    send,
  };
}

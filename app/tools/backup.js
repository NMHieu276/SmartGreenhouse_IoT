// Sao lưu CSDL SQLite và kiểm tra bản sao (ca T10).
//   node tools/backup.js backup [--db data/mqtt.sqlite] [--out ../demo_log/backup-AAAAMMDD-HHMMSS.sqlite]
//   node tools/backup.js verify <tep-sao-luu> [--db data/mqtt.sqlite]
// Chỉ đọc CSDL gốc; không cần dừng máy chủ. Khôi phục: dừng máy chủ, chép tệp sao lưu đè mqtt.sqlite, xóa -wal và -shm.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupDb, verifyBackup } from '../backup.js';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [cmd, ...rest] = process.argv.slice(2);
const args = Object.fromEntries(rest.reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1] ?? '']] : a), []));
const pos = rest.filter((v, i) => !v.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--')));
const src = path.resolve(args.db || path.join(APP, 'data', 'mqtt.sqlite'));

try {
  if (cmd === 'backup') {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const out = path.resolve(args.out || path.join(APP, 'data', 'backup', `mqtt-${stamp}.sqlite`));
    const r = backupDb(src, out);
    console.log(JSON.stringify(r, null, 2));
    console.log(JSON.stringify(verifyBackup(out, src), null, 2));
  } else if (cmd === 'verify' && pos[0]) {
    const r = verifyBackup(path.resolve(pos[0]), src);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 2);
  } else {
    console.log('Dung: node tools/backup.js backup [--db ...] [--out ...]  |  node tools/backup.js verify <tep-sao-luu> [--db ...]');
    process.exit(1);
  }
} catch (e) { console.error('Loi:', e.message); process.exit(1); }

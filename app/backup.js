// Sao lưu và kiểm tra bản sao CSDL SQLite (ca T10). Không cần dừng máy chủ: VACUUM INTO tạo bản sao nhất quán từ ảnh chụp của CSDL.
// Khôi phục = dừng máy chủ rồi chép tệp sao lưu đè lên app/data/mqtt.sqlite (và xóa mqtt.sqlite-wal, mqtt.sqlite-shm nếu còn).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const TABLES = ['mqtt_messages', 'commands', 'audit', 'rule_log', 'settings'];

export const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// Đếm dòng từng bảng và băm nội dung bảng mqtt_messages theo id <= maxId để so hai CSDL tại cùng một mốc.
export function snapshotStats(dbFile, maxId = null) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const existing = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const counts = {};
    for (const t of TABLES) counts[t] = existing.has(t) ? db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n : null;
    const lim = maxId ?? (existing.has('mqtt_messages') ? db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM mqtt_messages').get().m : 0);
    const h = crypto.createHash('sha256');
    let rows = 0;
    if (existing.has('mqtt_messages')) {
      for (const r of db.prepare('SELECT id, received_at, topic, payload FROM mqtt_messages WHERE id <= ? ORDER BY id').iterate(lim)) {
        h.update(`${r.id}|${r.received_at}|${r.topic}|`); h.update(Buffer.from(r.payload)); rows++;
      }
    }
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    return { counts, max_id: lim, rows_hashed: rows, messages_sha256: h.digest('hex'), integrity };
  } finally { db.close(); }
}

export function backupDb(srcFile, outFile) {
  if (!fs.existsSync(srcFile)) throw new Error(`khong thay CSDL: ${srcFile}`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  if (fs.existsSync(outFile)) throw new Error(`tep sao luu da ton tai: ${outFile}`);
  const t0 = Date.now();
  const db = new DatabaseSync(srcFile, { readOnly: true });
  try { db.exec(`VACUUM INTO '${outFile.replace(/'/g, "''")}'`); } finally { db.close(); }
  return { out: outFile, bytes: fs.statSync(outFile).size, sha256: sha256File(outFile), took_ms: Date.now() - t0 };
}

// So bản sao với CSDL gốc: cùng toàn vẹn, cùng số dòng và cùng băm nội dung tới id lớn nhất của bản sao.
export function verifyBackup(backupFile, srcFile) {
  const b = snapshotStats(backupFile);
  const s = snapshotStats(srcFile, b.max_id);
  const same = b.integrity === 'ok' && b.messages_sha256 === s.messages_sha256 && b.rows_hashed === s.rows_hashed;
  return { ok: same, backup: b, source_up_to_same_id: s };
}

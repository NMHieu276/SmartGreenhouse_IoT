// Lưu nguyên bản từng bản tin MQTT nhận được vào SQLite (dùng node:sqlite tích hợp).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openMessageStore(filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS mqtt_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      received_at TEXT NOT NULL,
      topic TEXT NOT NULL,
      payload BLOB NOT NULL,
      qos INTEGER NOT NULL,
      retain INTEGER NOT NULL,
      dup INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mqtt_messages_topic_time
      ON mqtt_messages(topic, received_at);
  `);

  const insert = db.prepare(`
    INSERT INTO mqtt_messages (received_at, topic, payload, qos, retain, dup)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  return {
    append(topic, payload, packet = {}, receivedAt = Date.now()) {
      const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
      return insert.run(
        new Date(receivedAt).toISOString(),
        topic,
        buf,
        packet.qos ?? 0,
        packet.retain ? 1 : 0,
        packet.dup ? 1 : 0
      ).lastInsertRowid;
    },
    close() {
      db.close();
    },
  };
}

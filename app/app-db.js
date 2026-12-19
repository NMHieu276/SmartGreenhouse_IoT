// Quản lý bảng nghiệp vụ (commands, audit, rule_log, settings) trong SQLite.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openAppDb(filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS commands (
      cmd_id TEXT PRIMARY KEY,
      dev TEXT NOT NULL,
      user TEXT NOT NULL,
      role TEXT NOT NULL,
      src TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      sent_at TEXT,
      sends INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      reason TEXT,
      ack_at TEXT,
      ack_payload TEXT,
      latency_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS commands_dev_time ON commands(dev, created_at);
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      user TEXT,
      role TEXT,
      ip TEXT,
      action TEXT NOT NULL,
      dev TEXT,
      cmd_id TEXT,
      detail TEXT,
      result TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rule_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      dev TEXT NOT NULL,
      rule TEXT NOT NULL,
      mode TEXT NOT NULL,
      t REAL,
      data_age_ms INTEGER,
      fan INTEGER,
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      cmd_id TEXT,
      test INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS rule_log_dev_time ON rule_log(dev, at);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const iso = (ts = Date.now()) => new Date(ts).toISOString();
  const q = {
    cmdInsert: db.prepare(`INSERT INTO commands (cmd_id, dev, user, role, src, payload, created_at, status)
                           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`),
    cmdSent: db.prepare('UPDATE commands SET sent_at = ?, sends = sends + 1 WHERE cmd_id = ?'),
    cmdStatus: db.prepare(`UPDATE commands SET status = ?, reason = ?, ack_at = ?, ack_payload = ?, latency_ms = ? WHERE cmd_id = ?`),
    cmdGet: db.prepare('SELECT * FROM commands WHERE cmd_id = ?'),
    cmdList: db.prepare('SELECT * FROM commands WHERE dev = ? ORDER BY created_at DESC LIMIT ?'),
    audit: db.prepare(`INSERT INTO audit (at, user, role, ip, action, dev, cmd_id, detail, result)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    auditList: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?'),
    rule: db.prepare(`INSERT INTO rule_log (at, dev, rule, mode, t, data_age_ms, fan, decision, reason, cmd_id, test)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    ruleList: db.prepare('SELECT * FROM rule_log WHERE dev = ? ORDER BY id DESC LIMIT ?'),
    getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  };

  return {
    iso,
    insertCommand: (c) => q.cmdInsert.run(c.cmd_id, c.dev, c.user, c.role, c.src, c.payload, iso(c.created_at)),
    markSent: (id, ts) => q.cmdSent.run(iso(ts), id),
    setCommandStatus: (c) => q.cmdStatus.run(c.status, c.reason ?? null, c.ack_at ?? null, c.ack_payload ?? null, c.latency_ms ?? null, c.cmd_id),
    getCommand: (id) => q.cmdGet.get(id),
    listCommands: (dev, limit = 30) => q.cmdList.all(dev, limit),
    audit: (a) => q.audit.run(iso(), a.user ?? null, a.role ?? null, a.ip ?? null, a.action, a.dev ?? null, a.cmd_id ?? null, a.detail ?? null, a.result),
    listAudit: (limit = 100) => q.auditList.all(limit),
    ruleLog: (r) => q.rule.run(iso(), r.dev, r.rule, r.mode, r.t ?? null, r.data_age_ms ?? null, r.fan ?? null, r.decision, r.reason, r.cmd_id ?? null, r.test ? 1 : 0),
    listRuleLog: (dev, limit = 50) => q.ruleList.all(dev, limit),
    getSetting: (k, dflt = null) => q.getSetting.get(k)?.value ?? dflt,
    setSetting: (k, v) => q.setSetting.run(k, String(v)),
    close() {
      db.close();
    },
  };
}

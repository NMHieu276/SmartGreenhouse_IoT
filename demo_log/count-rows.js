// Đếm số bản tin trong SQLite (chỉ đọc): node count-rows.js
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(require('path').join(__dirname, '..', 'app', 'data', 'mqtt.sqlite'), { readOnly: true });
const n = db.prepare("SELECT COUNT(*) n, MAX(id) m FROM mqtt_messages").get();
const t = db.prepare("SELECT COUNT(*) n FROM mqtt_messages WHERE topic LIKE '%/esp32-01/telemetry'").get();
console.log(JSON.stringify({ at: new Date().toISOString(), total: n.n, max_id: n.m, esp32_telemetry: t.n }));

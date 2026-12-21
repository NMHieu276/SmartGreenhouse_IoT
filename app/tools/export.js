// Xuất dữ liệu đo ra thư mục tệp (không cần chạy máy chủ), dùng làm minh chứng cho báo cáo.
//   node tools/export.js --dev esp32-01 --from 2026-12-18 --to 2026-12-19
//   node tools/export.js --dev esp32-01 --from 2026-12-19 --out ../demo_log/th02 --format json --db data/mqtt.sqlite
// Tạo trong thư mục --out (mặc định ./export): telemetry, events, status, commands (CSV hoặc JSON), summary.json
// và summary.csv (đếm mất/trùng theo từng lần khởi động). Chỉ đọc CSDL, không sửa gì.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExport, openExporter, todayLocal } from '../export.js';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') ? '' : all[i + 1] ?? '']] : acc), []));

if ('help' in args || !args.dev) {
  console.log('Dung: node tools/export.js --dev <thiet-bi> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--format csv|json] [--out <thu-muc>] [--db <mqtt.sqlite>]');
  process.exit(args.dev ? 0 : 1);
}

const from = args.from || todayLocal();
const to = args.to || from;
const format = args.format || 'csv';
const dbFile = path.resolve(args.db || process.env.DATA_DIR && path.join(process.env.DATA_DIR, 'mqtt.sqlite') || path.join(APP, 'data', 'mqtt.sqlite'));
const outDir = path.resolve(args.out || 'export');

if (!fs.existsSync(dbFile)) { console.error(`Khong thay CSDL: ${dbFile}`); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });

const exporter = openExporter(dbFile);
try {
  const jobs = [['telemetry', format], ['events', format], ['status', format], ['commands', format], ['summary', 'json'], ['summary', 'csv']];
  for (const [kind, fmt] of jobs) {
    const out = buildExport(exporter, { dev: args.dev, kind, from, to, format: fmt });
    const file = path.join(outDir, kind === 'summary' && fmt === 'csv' ? out.filename.replace('-summary-', '-boots-') : out.filename);
    fs.writeFileSync(file, out.body);
    console.log(`Da ghi ${file}`);
  }
} catch (e) {
  console.error(`Loi: ${e.message}`);
  process.exitCode = 1;
} finally {
  exporter.close();
}

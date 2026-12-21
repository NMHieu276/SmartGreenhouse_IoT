// Biểu mẫu "Xuất dữ liệu" dùng chung cho trang máy tính và app điện thoại.
// Gọi GET /api/export/<thiết bị>/<loại>?from=&to=&format= rồi lưu thành tệp; lỗi (chưa đăng nhập, ngày sai) hiện ngay dưới nút.
export function initExport(root, getDev) {
  const q = (n) => root.querySelector(`[data-ex="${n}"]`);
  const d = new Date();
  const today = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  if (!q('from').value) q('from').value = today;
  if (!q('to').value) q('to').value = today;

  q('go').addEventListener('click', async () => {
    const dev = getDev();
    const msg = q('msg');
    if (!dev) { msg.textContent = 'Chưa chọn thiết bị.'; return; }
    if (!q('from').value || !q('to').value) { msg.textContent = 'Chọn ngày bắt đầu và ngày kết thúc.'; return; }
    const url = `/api/export/${encodeURIComponent(dev)}/${q('kind').value}?from=${q('from').value}&to=${q('to').value}&format=${q('format').value}`;
    q('go').disabled = true;
    msg.textContent = 'Đang tạo tệp…';
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.err || `lỗi ${res.status}`);
      }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || 'du-lieu';
      if (window.GhsAndroid?.save) {
        // WebView của app Android không tải được blob: nên chuyển tệp sang mã gốc để lưu vào Download/NhaKinh
        const b64 = await new Promise((ok, no) => {
          const r = new FileReader();
          r.onload = () => ok(String(r.result).split(',')[1] || '');
          r.onerror = () => no(new Error('không đọc được tệp'));
          r.readAsDataURL(blob);
        });
        window.GhsAndroid.save(name, blob.type || 'application/octet-stream', b64);
      } else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      }
      msg.textContent = `Đã tải ${name} (${Math.max(0.1, Math.round(blob.size / 102.4) / 10)} KB).`;
    } catch (e) {
      msg.textContent = `Không tải được: ${e.message}`;
    } finally {
      q('go').disabled = false;
    }
  });
}

export const EXPORT_FIELDS = `
  <label>Từ ngày <input type="date" data-ex="from"></label>
  <label>Đến ngày <input type="date" data-ex="to"></label>
  <label>Loại dữ liệu
    <select data-ex="kind">
      <option value="telemetry">Số đo cảm biến (kèm boot, seq, bản gửi bù)</option>
      <option value="commands">Lệnh, ack và độ trễ</option>
      <option value="events">Sự kiện thiết bị</option>
      <option value="status">Trực tuyến / ngoại tuyến</option>
      <option value="summary">Tóm tắt (min/avg/max, mất/trùng, độ trễ)</option>
    </select>
  </label>
  <label>Định dạng
    <select data-ex="format"><option value="csv">CSV (mở bằng Excel)</option><option value="json">JSON</option></select>
  </label>`;

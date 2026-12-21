// Thẻ "Quản lý tài khoản" (chỉ vai admin). Gọi /api/users; mọi quyết định do máy chủ kiểm, giao diện chỉ ẩn/hiện.
const ROLE = { viewer: 'chỉ xem', operator: 'vận hành', admin: 'quản trị' };

export async function initUsers(root) {
  const q = (n) => root.querySelector(`[data-u="${n}"]`);
  const call = async (url, method = 'GET', body) => {
    const res = await fetch(url, {
      method, credentials: 'same-origin',
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
  };
  const say = (t, bad) => { q('msg').textContent = t; q('msg').dataset.bad = bad ? '1' : ''; };

  const me = await call('/api/me');
  if (!me.ok || !me.body.can?.users) return;   // không phải admin: thẻ giữ nguyên trạng thái ẩn
  root.hidden = false;

  const roleSelect = (value) => {
    const s = document.createElement('select');
    for (const r of Object.keys(ROLE)) {
      const o = document.createElement('option');
      o.value = r; o.textContent = `${r} · ${ROLE[r]}`; o.selected = r === value;
      s.append(o);
    }
    return s;
  };
  q('role').replaceChildren(...roleSelect('viewer').children);
  q('role').value = 'viewer';   // mặc định vai thấp nhất để tránh tạo nhầm quản trị

  async function load() {
    const r = await call('/api/users');
    if (!r.ok) { say(`Không tải được danh sách: ${r.body.err || r.status}`, true); return; }
    const rows = r.body.users.map((u) => {
      const tr = document.createElement('tr');
      const cell = (t) => { const td = document.createElement('td'); td.textContent = t; tr.append(td); return td; };
      cell(u.user + (u.user === r.body.me ? ' (bạn)' : ''));
      const role = roleSelect(u.role);
      role.disabled = u.user === r.body.me;
      role.onchange = async () => {
        const x = await call(`/api/users/${encodeURIComponent(u.user)}`, 'POST', { role: role.value });
        say(x.ok ? `Đã đổi vai ${u.user} thành ${role.value}.` : `Không đổi được: ${x.body.err || x.status}`, !x.ok);
        load();
      };
      cell('').append(role);
      cell(u.changed ? u.changed.slice(0, 16).replace('T', ' ') : '--');
      cell(u.createdBy || '--');
      const act = cell('');
      const pw = document.createElement('button');
      pw.type = 'button'; pw.textContent = 'Đặt mật khẩu';
      pw.onclick = async () => {
        const p = prompt(`Mật khẩu mới cho ${u.user} (tối thiểu 8 ký tự):`);
        if (p === null) return;
        const x = await call(`/api/users/${encodeURIComponent(u.user)}`, 'POST', { pass: p });
        say(x.ok ? `Đã đặt lại mật khẩu ${u.user}; các phiên đang đăng nhập của tài khoản này bị đóng.` : `Không đặt được: ${x.body.err || x.status}`, !x.ok);
      };
      const del = document.createElement('button');
      del.type = 'button'; del.textContent = 'Xóa'; del.disabled = u.user === r.body.me;
      del.onclick = async () => {
        if (!confirm(`Xóa tài khoản ${u.user}? Không hoàn tác được.`)) return;
        const x = await call(`/api/users/${encodeURIComponent(u.user)}`, 'DELETE');
        say(x.ok ? `Đã xóa ${u.user}.` : `Không xóa được: ${x.body.err || x.status}`, !x.ok);
        load();
      };
      act.append(pw, ' ', del);
      return tr;
    });
    q('rows').replaceChildren(...rows);
  }

  q('create').addEventListener('click', async () => {
    const name = q('name').value.trim(), pass = q('pass').value, role = q('role').value;
    if (!name || !pass) { say('Nhập tên đăng nhập và mật khẩu.', true); return; }
    const x = await call('/api/users', 'POST', { name, role, pass });
    if (x.ok) { q('name').value = ''; q('pass').value = ''; say(`Đã tạo tài khoản ${name} (${role}).`); }
    else say(`Không tạo được: ${x.body.err || x.status}`, true);
    load();
  });
  load();
}

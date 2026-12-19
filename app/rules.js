// Luật thông gió / làm mát tự động chạy trên server (hàm thuần, dễ kiểm thử).
// Dải trễ nhiệt độ:
//   t >= onAt (30°C) -> BẬT làm mát (LED xanh + Quạt Motor2 80%)
//   t <= offAt (28°C) -> TẮT làm mát (LED xanh tắt + Quạt 0%)
//   28 < t < 30 -> giữ nguyên trạng thái (chống bật/tắt liên tục)
export const RULE = {
  name: 'thong-gio-30-28',
  onAt: 30,
  offAt: 28,
  staleMs: 15000,
  minGapMs: 10000,
  renewMs: 30000,
  leaseS: 90,
  fanDutyOn: 80,
};

export function evaluate(tele, teleAt, ctx, rule = RULE) {
  const now = ctx.now ?? Date.now();
  if (ctx.mode !== 'auto') return { decision: 'skip', reason: 'che do thu cong: luat khong tac dong' };
  if (!tele) return { decision: 'skip', reason: 'chua co du lieu' };
  if (tele.lock) return { decision: 'skip', reason: 'node dang khoa an toan' };
  if (tele.pump?.st === 'LOI') return { decision: 'skip', reason: 'may bom dang LOI, cho xu ly' };
  if (tele.auto) return { decision: 'skip', reason: 'xung dot: che do tu dong tai node dang bat' };
  const age = now - teleAt;
  if (!(age <= rule.staleMs)) return { decision: 'skip', reason: `du lieu qua cu (${Math.round(age / 1000)} s)` };
  if (tele.code || tele.valid === false || typeof tele.t !== 'number' || !Number.isFinite(tele.t)) {
    return { decision: 'skip', reason: `loi cam bien (code ${tele.code ?? '?'}), khong dung so do` };
  }

  const on = !!tele.ledG;
  const t = tele.t;
  let want = on;
  let why;
  if (t >= rule.onAt) { want = true; why = `t=${t} >= ${rule.onAt}`; }
  else if (t <= rule.offAt) { want = false; why = `t=${t} <= ${rule.offAt}`; }
  else why = `${rule.offAt} < t=${t} < ${rule.onAt}: giu trang thai`;

  if (want !== on) {
    if (ctx.lastCmdAt && now - ctx.lastCmdAt < rule.minGapMs) {
      return { decision: 'hold', reason: `${why}; cho du ${rule.minGapMs / 1000} s giua hai lenh` };
    }
    return { decision: want ? 'on' : 'off', reason: why };
  }

  if (on && tele.fan?.by === 'auto' && (!ctx.lastOnAt || now - ctx.lastOnAt >= rule.renewMs)) {
    return { decision: 'renew', reason: `${why}; gia han lease ${rule.leaseS} s` };
  }
  return { decision: 'hold', reason: why };
}

export function commandFor(decision, rule = RULE) {
  if (decision === 'on' || decision === 'renew') {
    return { ledG: 1, fanDuty: rule.fanDutyOn, src: 'auto', lease: rule.leaseS };
  }
  if (decision === 'off') {
    return { ledG: 0, fanDuty: 0, src: 'auto' };
  }
  return null;
}

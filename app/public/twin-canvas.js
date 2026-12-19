// Gắn mô hình 3D (twin3d.js) vào trang điều hành: góc nhìn, bảng thông tin bộ phận, mực nước.
import { readView } from './dashboard.js';
import { createTwin, PARTS, webglAvailable } from './twin3d.js';

const $ = (s) => document.querySelector(s);
const canvas = $('#twinCanvas');

function inspect(key) {
  const info = PARTS[key];
  if (!info) return;
  $('#inspectTitle').textContent = info[0];
  $('#inspectText').textContent = info[1];
}

const twin = webglAvailable()
  ? createTwin({
    canvas,
    getView: readView,
    getRule: () => readView().rule,
    onSelect: inspect,
    onStats: ({ water }) => {
      $('#wBar').style.width = `${Math.round(water)}%`;
      $('#wPct').textContent = `${Math.round(water)}%`;
    },
  })
  : null;

if (!twin) {
  $('#viewState').textContent = 'Trình duyệt không hỗ trợ WebGL nên không vẽ được mô hình 3D.';
  $('#viewState').hidden = false;
} else {
  for (const b of document.querySelectorAll('#views button')) {
    b.onclick = () => {
      twin.setCam(b.dataset.cam);
      for (const x of document.querySelectorAll('#views button')) x.classList.toggle('on', x === b);
    };
  }
}

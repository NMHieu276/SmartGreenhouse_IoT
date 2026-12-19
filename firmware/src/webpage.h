#pragma once
const char INDEX_HTML[] PROGMEM = R"HTML(<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SmartGreenhouse ESP32</title>
<style>
body{font-family:system-ui,sans-serif;background:#f3f6f5;color:#1b322b;margin:0;padding:18px}
.wrap{max-width:640px;margin:auto;display:grid;gap:14px}
.card{background:#fff;border:1px solid #dce6e0;border-radius:14px;padding:16px}
h1{margin:0 0 6px;font-size:20px}h2{margin:0 0 10px;font-size:15px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.val{font-size:28px;font-weight:700;color:#197653}
button{padding:9px 12px;border-radius:9px;border:1px solid #cbd9d1;background:#fff;font-weight:600;cursor:pointer}
button.on{background:#197653;color:#fff;border-color:#197653}
button.red{background:#bd3f3c;color:#fff;border-color:#bd3f3c}
.row{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #edf2ef}
</style></head><body><div class="wrap">
<div class="card"><h1>SmartGreenhouse ESP32 (Local)</h1><div id="st">Dang tai...</div></div>
<div class="grid">
  <div class="card"><div>Nhiet do</div><div class="val"><span id="t">--</span> &deg;C</div></div>
  <div class="card"><div>Do am</div><div class="val"><span id="h">--</span> %</div></div>
</div>
<div class="card"><h2>Den &amp; Thiet bi</h2>
  <div class="row"><span>LED Do (GPIO 25)</span><button id="bR" onclick="tog('ledR')">--</button></div>
  <div class="row"><span>LED Xanh (GPIO 26)</span><button id="bG" onclick="tog('ledG')">--</button></div>
  <div class="row"><span>Dai LED (GPIO 14/13)</span><div>
    <button onclick="set({ledArray:0})">Tat</button>
    <button onclick="set({ledArray:1})">Bat</button>
    <button onclick="set({ledArray:2})">Nhay</button>
  </div></div>
  <div class="row"><span>Quat Motor 2 (GPIO 18/19)</span><div>
    <button onclick="set({fanDuty:0})">Tat</button>
    <button onclick="set({fanDuty:50})">50%</button>
    <button onclick="set({fanDuty:100})">100%</button>
  </div></div>
  <div class="row"><span>May bom Motor 1 (GPIO 32/33)</span><div>
    <button class="on" onclick="ctrl({cmd:'start'})">Chay bom</button>
    <button class="red" onclick="ctrl({cmd:'stop'})">Dung bom</button>
  </div></div>
</div>
</div><script>
let cur={};
async function load(){const r=await fetch('/api/state');cur=await r.json();
  document.getElementById('t').textContent=cur.t??'--';
  document.getElementById('h').textContent=cur.h??'--';
  document.getElementById('st').textContent='Bom: '+cur.fsm.st+' | Quat: '+cur.fanDuty+'% | IP: '+cur.ip;
  const rB=document.getElementById('bR');rB.textContent=cur.ledR?'BAT':'TAT';rB.className=cur.ledR?'on':'';
  const gB=document.getElementById('bG');gB.textContent=cur.ledG?'BAT':'TAT';gB.className=cur.ledG?'on':'';
}
async function set(o){const p=new URLSearchParams(o);await fetch('/api/set?'+p);load();}
async function ctrl(o){const p=new URLSearchParams(o);await fetch('/api/ctrl?'+p);load();}
function tog(k){set({[k]:cur[k]?0:1});}
load();setInterval(load,2000);
</script></body></html>)HTML";

// model.js — 「模型」區：匯入 ESP32 匯出的 model.json／model_history.csv，重算驗證係數，並用 CSV 做回測
// 算法和 ESP32 的 predict.cpp 一模一樣（改那邊要記得改這裡）
'use strict';

const MV = [
  { k: 'temp',  n: '溫度',       u: '°C',  d: 2, c: '#fb923c' },
  { k: 'hum',   n: '濕度',       u: '%',   d: 1, c: '#38bdf8' },
  { k: 'press', n: '海平面氣壓', u: 'hPa', d: 2, c: '#a78bfa' },
];
const CN = ['a', 'b', 'c1', 'c2', 'c3', 'c4'];
const BIN_S = 300, NBIN = 288, MIN_BINS = 36, STEP_MIN = 15, STEPS = 12;
// 可調參數（和 ESP32 predict.h 的 PredParams 相同；預設值也相同）
const DEF = { tauFull: 12, tauTrend: 3, fullSpanH: 12, damp: 0.75, anchorH: 2, ridge: 0.001 };
const PK = ['tauFull', 'tauTrend', 'fullSpanH', 'damp', 'anchorH', 'ridge'];   // 順序 = ESP32 網址 ?predcfg= 的順序
const PN = { tauFull: '記憶長度（滿 12 小時後）', tauTrend: '記憶長度（資料還少時）', fullSpanH: '滿幾小時才加日夜波浪', damp: '斜線多快變平', anchorH: '多久改成相信曲線', ridge: '煞車大小（ridge）' };
const PU = { tauFull: '小時', tauTrend: '小時', fullSpanH: '小時', damp: '小時', anchorH: '小時', ridge: '× Σw' };
let MXI = null;
let model = null, mhist = null, mVar = 'temp', hVar = 'temp', hWhat = 'b', bt = null, btVar = 'temp';

// ---------- 和 ESP32 相同的算法 ----------
function feats(t, full) {
  if (!full) return [1, t];
  const w1 = 2 * Math.PI / 24, w2 = 2 * Math.PI / 12;
  return [1, t, Math.sin(w1 * t), Math.cos(w1 * t), Math.sin(w2 * t), Math.cos(w2 * t)];
}
function solve(A, b) {                       // 高斯消去法（部分選主元）
  const n = b.length;
  A = A.map(r => r.slice()); b = b.slice();
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < n; r++) { const m = A[r][c] / A[c][c]; for (let k = c; k < n; k++) A[r][k] -= m * A[c][k]; b[r] -= m * b[c]; }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) { let s = b[r]; for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k]; x[r] = s / A[r][r]; }
  return x;
}
// pts = [[t, y], …]；回傳 {coef, rmse}
function fit(pts, full, P = DEF) {
  if (pts.length < MIN_BINS) return null;
  const tau = full ? P.tauFull : P.tauTrend, nf = full ? 6 : 2;
  const A = Array.from({ length: nf }, () => new Array(nf).fill(0)), b = new Array(nf).fill(0);
  let ws = 0;
  pts.forEach(([t, y]) => {
    const w = Math.exp(t / tau), f = feats(t, full);
    for (let r = 0; r < nf; r++) { b[r] += w * f[r] * y; for (let c = 0; c < nf; c++) A[r][c] += w * f[r] * f[c]; }
    ws += w;
  });
  for (let r = 1; r < nf; r++) A[r][r] += P.ridge * ws;
  const coef = solve(A, b);
  if (!coef) return null;
  const rmse = Math.sqrt(mean(pts.map(([t, y]) => (y - modelAt(coef, full, t, P)) ** 2)));
  return { coef, rmse };
}
function modelAt(coef, full, t, P = DEF) {
  if (!full && t > 0) t = P.damp * (1 - Math.exp(-t / P.damp));   // 阻尼趨勢
  const f = feats(t, full);
  return coef.reduce((s, c, i) => s + c * f[i], 0);
}
function predict(coef, full, now, tH, P = DEF) {
  const bias = now - modelAt(coef, full, 0, P);
  return modelAt(coef, full, tH, P) + bias * Math.exp(-tH / P.anchorH);
}
const tend = d => d >= 1.6 ? 1 : d <= -1.6 ? -1 : 0;
// 週期項 → 振幅、最高點（相對建模時間幾小時）
function cycle(c1, c2, period) {
  const A = Math.hypot(c1, c2);
  let tp = Math.atan2(c1, c2) / (2 * Math.PI / period);      // c1 sin + c2 cos = A cos(ω(t − tp))
  tp = ((tp % period) + period) % period;
  return { A, tp };
}

// ---------- 匯入 ----------
function readModel(text, name) {
  const m = JSON.parse(text);
  if (m.format !== 'weather-station-model-v1') throw new Error('不是氣象站匯出的 model.json');
  m.name = name;
  return m;
}
function readHistory(text) {
  const L = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  const h = L[0].split(',');
  if (h[0] !== 'time' || h[1] !== 'uptime_s') throw new Error('不是 model_history.csv');
  return L.slice(1).map(l => { const p = l.split(','), o = {}; h.forEach((k, i) => o[k] = k === 'time' ? p[i] : (p[i] === '' || p[i] === undefined ? null : +p[i])); return o; });
}
async function addModelFiles(list) {
  for (const f of list) {
    try {
      const t = await f.text();
      if (/\.json$/i.test(f.name)) { model = readModel(t, f.name); setParamInputs({ ...DEF, ...(model.params || {}) }); }
      else if (/^\uFEFF?time,uptime_s/.test(t)) mhist = readHistory(t);
      else if (/^#\s*model_made|^\uFEFF?t_hours/.test(t)) alert(f.name + '：訓練資料已經包含在 model.json 裡，匯入 model.json 就好');
      else { addFile(f.name, t); rebuild(); }                    // 一般的長期紀錄 CSV 交給上面的「檔案」區
    } catch (e) { alert(f.name + '：' + e.message); }
  }
  renderModel();
}
$('mIn').onchange = e => { addModelFiles([...e.target.files]); e.target.value = ''; };
const mdrop = $('mdrop');
['dragenter', 'dragover'].forEach(t => mdrop.addEventListener(t, e => { e.preventDefault(); mdrop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => mdrop.addEventListener(t, e => { e.preventDefault(); mdrop.classList.remove('over'); }));
mdrop.addEventListener('drop', e => addModelFiles([...e.dataTransfer.files]));

// ---------- 畫面 ----------
function hoursAxis(min, max) {
  return { type: 'linear', min, max, grid: GRID, ticks: { ...TICK, stepSize: max - min > 12 ? 3 : 1, callback: v => v === 0 ? '現在' : (v > 0 ? '+' : '') + v + ' 時' } };
}
function renderModel() {
  wzStatus();
  if (model) { if (!MXI) MXI = MX($('mxBox')); MXI.set(model); }
  const box = $('mOut');
  if (!model) { box.className = 'empty'; box.innerHTML = '匯入 ESP32 網頁「預測 → 匯出模型」下載的 model.json（係數紀錄 model_history.csv 也可以一起放）'; renderHist(); return; }
  const m = model, full = m.full, made = m.made || '（ESP32 當時沒有正確時間）', MP = { ...DEF, ...(m.params || {}) };
  const madeMs = m.made ? parseTime(m.made).ms : null;
  // 1. 重算
  const re = {};
  MV.forEach(v => {
    const pts = m.train.t.map((t, i) => [t, m.train[v.k][i]]).filter(p => p[1] != null);
    re[v.k] = fit(pts, full, MP);
  });
  // 2. 係數表 + 驗證
  let allOk = true;
  const rows = MV.map(v => {
    const esp = m.vars[v.k], r = re[v.k];
    if (!r) { allOk = false; return '<tr><td>' + v.n + '</td><td colspan="5">資料點不夠，無法重算</td></tr>'; }
    return esp.coef.map((c, i) => {
      const d = r.coef[i] - c, ok = Math.abs(d) <= 0.002 + 5e-4 * Math.abs(c);
      if (!ok) allOk = false;
      return '<tr><td>' + (i ? '' : '<b style="color:' + v.c + '">' + v.n + '</b>') + '</td><td>' + CN[i] + '</td><td>' + c.toFixed(6) + '</td><td>' + r.coef[i].toFixed(6) + '</td><td>' + d.toExponential(1) + '</td><td>' + (ok ? '<span style="color:var(--ok)">✓</span>' : '<span style="color:var(--bad)">✕</span>') + '</td></tr>';
    }).join('');
  }).join('');
  // 預測值也重算比一次
  let pdMax = 0;
  MV.forEach(v => { const r = re[v.k]; if (!r) return; m.vars[v.k].pred.forEach((p, k) => { pdMax = Math.max(pdMax, Math.abs(predict(r.coef, full, m.vars[v.k].now, (k + 1) * STEP_MIN / 60, MP) - p)); }); });
  if (pdMax > 0.02) allOk = false;
  // 3. 係數的意義
  const mean_ = MV.map(v => {
    const c = m.vars[v.k].coef, rm = m.vars[v.k].rmse;
    let s = '<div class="ck"><i style="color:' + v.c + '">●</i><div><b>' + v.n + '</b><span>平均值 a = ' + c[0].toFixed(v.d) + ' ' + v.u + '，趨勢 b = ' + (c[1] >= 0 ? '+' : '') + c[1].toFixed(3) + ' ' + v.u + '／小時，擬合誤差 ±' + rm.toFixed(v.d) + ' ' + v.u;
    if (full && c.length >= 6) {
      const c24 = cycle(c[2], c[3], 24), c12 = cycle(c[4], c[5], 12);
      const at = tp => madeMs ? fmtT(madeMs + tp * 3600e3).split(' ')[1] : '建模後 ' + tp.toFixed(1) + ' 小時';
      s += '<br>日夜變化（24 小時週期）振幅 ±' + c24.A.toFixed(v.d) + ' ' + v.u + '，最高點約 ' + at(c24.tp) + '；12 小時週期振幅 ±' + c12.A.toFixed(v.d) + ' ' + v.u + '，最高點約 ' + at(c12.tp) + (madeMs ? '、' + at(c12.tp + 12) : '');
    }
    return s + '</span></div></div>';
  }).join('');
  box.className = '';
  box.innerHTML =
    '<div class="card score-box"><div class="score" style="color:' + (allOk ? 'var(--ok)' : 'var(--bad)') + '">' + (allOk ? '✓' : '✕') + '</div><div><b>' + esc(m.name) + '</b><br><span class="note" style="margin:0">建模時間 ' + esc(made) + '・' +
    (full ? '完整模型（趨勢 + 24h、12h 週期）' : '只有趨勢（資料不到 12 小時）') + '・' + m.bins + ' 個 5 分鐘點（' + m.spanH.toFixed(1) + ' 小時）・權重 ' + esc(m.weight) + '<br>' +
    (allOk ? '網站用同一套算法重算，係數和預測值都和 ESP32 一致（預測值最大差 ' + pdMax.toFixed(4) + '）' : '重算結果和 ESP32 不一致，請檢查（預測值最大差 ' + pdMax.toFixed(4) + '）') + '</span></div></div>' +
    '<div class="card"><div class="ch-hd"><b>公式</b></div><p class="mono">' + esc(m.formula) + '</p><p class="note">權重 ' + esc(m.weight) + '（越新越重要）・' + esc(m.ridgeNote) + '・' + esc(m.damped) + '・' + esc(m.anchor) + '</p></div>' +
    '<div class="card">' + mean_ + '</div>' +
    '<div class="card tbl"><div class="ch-hd"><b>係數驗證（ESP32 vs 網站重算）</b></div><table><thead><tr><th>變數</th><th>係數</th><th>ESP32</th><th>網站重算</th><th>差</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '<p class="note">差異來自 model.json 裡的訓練資料只存到小數 3 位；在誤差範圍內就算一致。</p></div>' +
    '<div class="card"><div class="ch-hd"><b id="mTitle">--</b><button class="mini" data-png="mChart">存成圖片</button></div><div class="chips" id="mChips"></div><div class="cv tall"><canvas id="mChart"></canvas></div>' +
    '<div class="legend"><span><i style="background:#94a3b8"></i>點 = 訓練資料（5 分鐘平均）</span><span>實線 = 模型擬合</span><span>虛線 = 往後 3 小時預測</span></div></div>';
  $('mChips').innerHTML = MV.map(v => '<button class="chip' + (v.k === mVar ? ' on' : '') + '" data-k="' + v.k + '" style="color:' + v.c + '">' + v.n + '</button>').join('');
  $('mChips').querySelectorAll('.chip').forEach(b => b.onclick = () => { mVar = b.dataset.k; renderModel(); });
  const v = MV.find(x => x.k === mVar), esp = m.vars[v.k];
  $('mTitle').textContent = v.n + '（' + v.u + '）';
  const tr = m.train.t.map((t, i) => ({ x: t, y: m.train[v.k][i] })).filter(p => p.y != null);
  const t0 = Math.floor(Math.min(...m.train.t));
  const fitLine = [], predLine = [{ x: 0, y: esp.now }];
  for (let t = t0; t <= 0.001; t += 0.25) fitLine.push({ x: t, y: modelAt(esp.coef, full, t, MP) });
  esp.pred.forEach((p, k) => predLine.push({ x: (k + 1) * STEP_MIN / 60, y: p }));
  chart('mChart', { type: 'line', data: { datasets: [
    { label: '訓練資料', type: 'scatter', data: tr, backgroundColor: v.c + '88', pointRadius: 2 },
    { label: '模型擬合', data: fitLine, borderColor: v.c, borderWidth: 2 },
    { label: '預測', data: predLine, borderColor: v.c, borderWidth: 2, borderDash: [6, 4] }] },
    options: baseOpts({ plugins: { legend: { labels: { color: '#cbd5e1', boxWidth: 12 } }, tooltip: { callbacks: { title: it => it.length ? (it[0].parsed.x >= 0 ? '+' : '') + it[0].parsed.x.toFixed(2) + ' 小時' : '' } } },
      scales: { x: hoursAxis(t0, 3), y: { grid: GRID, ticks: TICK } } }) });
  renderHist();
}

function renderHist() {
  const box = $('mhOut');
  if (!mhist || !mhist.length) { box.className = 'empty'; box.innerHTML = '匯入 model_history.csv 後顯示（ESP32 每 10 分鐘建一次模型，記最近 24 小時）'; return; }
  box.className = '';
  const WH = [['b', '趨勢（每小時）'], ['A24', '日夜振幅'], ['A12', '12 小時週期振幅'], ['rmse', '擬合誤差'], ['a', '平均值']];
  box.innerHTML = '<div class="card"><div class="ch-hd"><b id="mhTitle">--</b><button class="mini" data-png="mhChart">存成圖片</button></div><div class="chips" id="mhVar"></div><div class="chips" id="mhWhat"></div><div class="cv"><canvas id="mhChart"></canvas></div>' +
    '<p class="note">共 ' + mhist.length + ' 次建模。係數穩定 = 模型可靠；突然跳動通常是資料剛滿 12 小時（從只有趨勢換成完整模型），或天氣型態改變。</p></div>';
  $('mhVar').innerHTML = MV.map(v => '<button class="chip' + (v.k === hVar ? ' on' : '') + '" data-k="' + v.k + '" style="color:' + v.c + '">' + v.n + '</button>').join('');
  $('mhWhat').innerHTML = WH.map(([k, n]) => '<button class="chip' + (k === hWhat ? ' on' : '') + '" data-w="' + k + '">' + n + '</button>').join('');
  $('mhVar').querySelectorAll('.chip').forEach(b => b.onclick = () => { hVar = b.dataset.k; renderHist(); });
  $('mhWhat').querySelectorAll('.chip').forEach(b => b.onclick = () => { hWhat = b.dataset.w; renderHist(); });
  const v = MV.find(x => x.k === hVar), useTime = mhist.every(r => r.time);
  const val = r => {
    const g = k => r[hVar + '_' + k];
    if (hWhat === 'A24') return g('c1') == null ? null : Math.hypot(g('c1'), g('c2'));
    if (hWhat === 'A12') return g('c3') == null ? null : Math.hypot(g('c3'), g('c4'));
    return g(hWhat);
  };
  const pts = mhist.map(r => ({ x: useTime ? parseTime(r.time).ms : r.uptime_s / 3600, y: val(r) }));
  $('mhTitle').textContent = v.n + '：' + WH.find(w => w[0] === hWhat)[1];
  const xs = pts.map(p => p.x);
  chart('mhChart', { type: 'line', data: { datasets: [{ label: v.n, data: pts, borderColor: v.c, borderWidth: 2, pointRadius: 2, spanGaps: false }] },
    options: baseOpts({ scales: { x: useTime ? timeAxis(Math.min(...xs), Math.max(...xs)) : { type: 'linear', grid: GRID, ticks: { ...TICK, callback: x => x.toFixed(1) + ' 時' } }, y: { grid: GRID, ticks: TICK } } }) });
}

// ---------- 回測：用 CSV 長期紀錄模擬「每隔一段時間建一次模型」，再和實際值對答案 ----------
// 先把每個時間點的 5 分鐘平均、實際值算好（和參數無關），之後換參數只要重新擬合，自動調整才跑得快
function actual(rows, T, j) {                    // T 前後 150 秒的平均
  let lo = 0, hi = rows.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid].t < T - 150e3) lo = mid + 1; else hi = mid; }
  let s = 0, n = 0;
  for (let i = lo; i < rows.length && rows[i].t <= T + 150e3; i++) { const y = rows[i].v[MV[j].k]; if (y != null) { s += y; n++; } }
  return n ? s / n : null;
}
function prepare(stepMin) {
  const rows = merged.filter(r => !r.flagged);
  if (rows.length < 300) return { err: '資料太少：至少要幾個小時的 1 分鐘紀錄' };
  const out = [], first = rows[0].t, last = rows[rows.length - 1].t;
  let i0 = 0;
  for (let T0 = first + 3 * 3600e3; T0 <= last - 3600e3; T0 += stepMin * 60e3) {
    while (i0 + 1 < rows.length && rows[i0 + 1].t <= T0) i0++;
    if (T0 - rows[i0].t > 300e3) continue;                     // 這時候沒資料（中斷）
    const B = Array.from({ length: NBIN }, () => ({ s: [0, 0, 0], n: [0, 0, 0] }));
    for (let i = i0; i >= 0; i--) {
      const ago = (T0 - rows[i].t) / 1000;
      if (ago >= NBIN * BIN_S) break;
      const b = B[Math.floor(ago / BIN_S)];
      MV.forEach((v, j) => { const y = rows[i].v[v.k]; if (y != null) { b.s[j] += y; b.n[j]++; } });
    }
    let nb = 0, oldest = -1;
    B.forEach((b, i) => { if (b.n[2]) { nb++; oldest = i; } });
    if (nb < MIN_BINS) continue;
    const pts = [0, 1, 2].map(j => { const p = []; B.forEach((b, i) => { if (b.n[j]) p.push([-(i * BIN_S + BIN_S / 2) / 3600, b.s[j] / b.n[j]]); }); return p; });
    const now = MV.map(v => rows[i0].v[v.k]);
    if (now.some(x => x == null)) continue;
    out.push({ T0, pts, now, spanH: (oldest + 1) * BIN_S / 3600,
      a1: [0, 1, 2].map(j => actual(rows, T0 + 3600e3, j)), a3: [0, 1, 2].map(j => actual(rows, T0 + 3 * 3600e3, j)), past: actual(rows, T0 - 3 * 3600e3, 2) });
  }
  return { list: out };
}
function evaluate(prep, P) {
  const o = { n1: 0, n3: 0, m1: [0, 0, 0], p1: [0, 0, 0], m3: [0, 0, 0], p3: [0, 0, 0], tm: 0, tp: 0, tn: 0, series: [], fullN: 0, P };
  for (const x of prep.list) {
    const full = x.spanH >= P.fullSpanH;
    const fs = x.pts.map(p => fit(p, full, P));
    if (fs.some(f => !f)) continue;
    if (full) o.fullN++;
    const pred1 = fs.map((f, j) => predict(f.coef, full, x.now[j], 1, P)), pred3 = fs.map((f, j) => predict(f.coef, full, x.now[j], 3, P));
    if (x.a1.every(v => v != null)) { o.n1++; for (let j = 0; j < 3; j++) { o.m1[j] += Math.abs(pred1[j] - x.a1[j]); o.p1[j] += Math.abs(x.now[j] - x.a1[j]); } }
    if (x.a3.every(v => v != null)) {
      o.n3++; for (let j = 0; j < 3; j++) { o.m3[j] += Math.abs(pred3[j] - x.a3[j]); o.p3[j] += Math.abs(x.now[j] - x.a3[j]); }
      const real = tend(x.a3[2] - x.now[2]);
      o.tn++; if (tend(pred3[2] - x.now[2]) === real) o.tm++;
      if (x.past != null && tend(x.now[2] - x.past) === real) o.tp++;
    }
    o.series.push({ T0: x.T0, pred3, full });
  }
  ['m1', 'p1'].forEach(k => o[k] = o[k].map(v => o.n1 ? v / o.n1 : null));
  ['m3', 'p3'].forEach(k => o[k] = o[k].map(v => o.n3 ? v / o.n3 : null));
  // 分數 = 模型誤差 ÷ 不預測誤差，三個變數、1 和 3 小時平均；小於 1 代表比不預測好
  const r = [];
  for (let j = 0; j < 3; j++) { if (o.n1 && o.p1[j] > 1e-9) r.push(o.m1[j] / o.p1[j]); if (o.n3 && o.p3[j] > 1e-9) r.push(o.m3[j] / o.p3[j]); }
  o.score = r.length ? mean(r) : null;
  return o;
}

// 參數輸入框
$('btParams').innerHTML = PK.map(k => '<label>' + PN[k] + '<input type="number" step="any" id="bp-' + k + '"><small>' + PU[k] + '</small></label>').join('');
function setParamInputs(P) { PK.forEach(k => $('bp-' + k).value = P[k]); }
function getParamInputs() { const P = {}; for (const k of PK) { const v = parseFloat($('bp-' + k).value); if (!isFinite(v) || v <= 0 && k !== 'ridge' || v < 0) return null; P[k] = v; } return P; }
setParamInputs(DEF);
$('btDef').onclick = () => setParamInputs(model && model.params ? { ...DEF, ...model.params } : DEF);
let prep = null, prepStep = null, tune = null;
function needPrep() {
  const st = +$('btStep').value;
  if (!prep || prepStep !== st) { prep = prepare(st); prepStep = st; }
  return prep;
}
$('btRun').onclick = () => {
  if (!merged.length) { $('btOut').className = 'empty'; $('btOut').innerHTML = '先完成第 1 步：放入長期紀錄 CSV'; return; }
  const P = getParamInputs();
  if (!P) { $('btOut').className = 'empty'; $('btOut').innerHTML = '參數要是正數'; return; }
  $('btOut').className = 'empty'; $('btOut').innerHTML = '計算中…';
  setTimeout(() => { const pr = needPrep(); bt = pr.err ? { err: pr.err } : evaluate(pr, P); renderBt(); }, 30);
};
// 自動調整：把常見的參數組合都回測一遍，找分數最低（最準）的
// 試的組合（81 組）；ridge 和完整模型門檻影響小，用目前輸入框的值
const TUNE = { tauFull: [6, 12, 24], tauTrend: [1.5, 3, 6], damp: [0.5, 1, 2], anchorH: [1, 2, 4] };
$('btTune').onclick = () => {
  if (!merged.length) { $('btOut').className = 'empty'; $('btOut').innerHTML = '先完成第 1 步：放入長期紀錄 CSV'; return; }
  const pr = needPrep();
  if (pr.err) { bt = { err: pr.err }; renderBt(); return; }
  const combos = [];
  const base = getParamInputs() || DEF;
  for (const a of TUNE.tauFull) for (const b of TUNE.tauTrend) for (const c of TUNE.damp) for (const d of TUNE.anchorH)
    combos.push({ tauFull: a, tauTrend: b, damp: c, anchorH: d, ridge: base.ridge, fullSpanH: base.fullSpanH });
  const res = [], btn = $('btTune');
  btn.disabled = true;
  let i = 0;
  const step = () => {      // 分批跑，畫面不會卡住
    const t0 = performance.now();
    while (i < combos.length && performance.now() - t0 < 40) { const r = evaluate(pr, combos[i++]); if (r.score != null) res.push(r); }
    $('btOut').className = 'empty'; $('btOut').innerHTML = '自動調整中… ' + i + ' / ' + combos.length;
    if (i < combos.length) { setTimeout(step, 0); return; }
    btn.disabled = false;
    res.sort((a, b) => a.score - b.score);
    const cur = evaluate(pr, getParamInputs() || DEF);
    tune = { top: res.slice(0, 5), cur, n: combos.length };
    setParamInputs(res[0].P);
    bt = res[0];
    renderBt();
  };
  step();
};
function predcfgUrl(P) {
  let base = ($('btEsp').value.trim() || 'http://192.168.4.1').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) base = 'http://' + base;
  return base + '/?predcfg=' + PK.map(k => P[k]).join(',') + '#mg';
}
function renderBt() {
  const box = $('btOut');
  if (!bt) return;
  if (bt.err) { box.className = 'empty'; box.innerHTML = esc(bt.err); return; }
  if (!bt.series.length) { box.className = 'empty'; box.innerHTML = '找不到可以回測的時間點：要有連續 4 小時以上的資料'; return; }
  box.className = '';
  const cell = (m, p) => m == null ? '<td>--</td><td>--</td>' : '<td' + (m <= p ? ' style="color:var(--ok);font-weight:700"' : '') + '>' + m.toFixed(3) + '</td><td' + (p < m ? ' style="color:var(--ok);font-weight:700"' : '') + '>' + p.toFixed(3) + '</td>';
  const pct = (a, n) => n ? Math.round(a / n * 100) + '%' : '--';
  const pstr = P => PK.map(k => PN[k] + ' ' + P[k]).join('、');
  wzStatus();
  const verdict = (() => {
    const sc = bt.score; if (sc == null) return '';
    const good = sc < 1, pctv = Math.round(Math.abs(1 - sc) * 100);
    let h = '<div class="verdict ' + (good ? 'good' : 'bad') + '">' + (tune && tune.top[0] === bt ? '自動調整找到的最好一組：' : '這組參數：') + '分數 <b class="n">' + sc.toFixed(3) + '</b><br>' +
      (good ? '比「不預測」準約 ' + pctv + '%，可以用。' : '比「不預測」差約 ' + pctv + '%（模型還沒贏）。');
    if (tune && tune.top[0] === bt && tune.cur.score != null) h += '<br>原本的參數分數 ' + tune.cur.score.toFixed(3) + (sc < tune.cur.score - 0.005 ? '，新的比較好。' : '，差不多，不一定要改。');
    if (!good) h += '<br><small>通常是資料太短（建議 2 天以上）或天氣太穩定。先別套用，累積更多資料再調。</small>';
    return h + '</div>';
  })();
  const ap = $('apOut');
  if (tune && tune.top[0]) {
    const best = tune.top[0];
    ap.className = ''; ap.innerHTML = (best.score >= 1 ? '<p class="note" style="color:var(--warn)">最好的一組也還沒贏過「不預測」，建議先別套用。</p>' : '') +
      '<a class="btn pri" style="text-decoration:none;margin-top:8px" href="' + esc(predcfgUrl(best.P)) + '">套用到 ESP32（' + PK.map(k => best.P[k]).join('、') + '）</a>' +
      '<p class="note">要和氣象站在同一個網路，或連著它的熱點，才打得開。</p>';
  }
  let tuneHtml = '';
  if (tune && tune.top[0] === bt) {
    tuneHtml = '<details class="card tbl fold"><summary>自動調整：前幾名和原本參數（試了 ' + tune.n + ' 組）</summary><table><thead><tr><th>#</th><th>分數</th>' + PK.map(k => '<th>' + PN[k] + '</th>').join('') + '</tr></thead><tbody>' +
      tune.top.map((r, i) => '<tr><td>' + (i + 1) + '</td><td' + (i ? '' : ' style="color:var(--ok);font-weight:700"') + '>' + r.score.toFixed(3) + '</td>' + PK.map(k => '<td>' + r.P[k] + '</td>').join('') + '</tr>').join('') +
      '<tr><td>原本</td><td>' + (tune.cur.score == null ? '--' : tune.cur.score.toFixed(3)) + '</td>' + PK.map(k => '<td>' + tune.cur.P[k] + '</td>').join('') + '</tr></tbody></table>' +
      '<p class="note">分數 = 模型誤差 ÷ 不預測的誤差（溫濕壓、1 和 3 小時平均），越小越好，小於 1 才算比不預測準。最好的那組已經填進上面的參數。' +
      (tune.top[0].score >= 1 ? '<b>最好的一組也沒有比不預測準（分數 ≥ 1），通常是資料太少、還不到 12 小時，建議先別套用，累積更多資料再調。</b>' : tune.cur.score != null && tune.top[0].score > tune.cur.score - 0.01 ? '<b>和原本差不多，不一定要改。</b>' : '') + '資料越多（建議 2 天以上）結果越可信；資料少時容易「只對這幾天準」。</p>' +
      '</details>';
  }
  box.innerHTML = verdict + tuneHtml + '<div class="kpis" style="margin-top:12px"><div class="kpi"><span>建模次數</span><b>' + bt.series.length + '</b><small>其中完整模型 ' + bt.fullN + ' 次</small></div>' +
    '<div class="kpi"><span>分數（越小越好）</span><b>' + (bt.score == null ? '--' : bt.score.toFixed(3)) + '</b><small>模型誤差 ÷ 不預測誤差</small></div>' +
    '<div class="kpi"><span>氣壓趨勢猜中：模型</span><b>' + pct(bt.tm, bt.tn) + '</b><small>' + bt.tm + '/' + bt.tn + '（預測的未來 3 小時）</small></div>' +
    '<div class="kpi"><span>氣壓趨勢猜中：MSP430 做法</span><b>' + pct(bt.tp, bt.tn) + '</b><small>' + bt.tp + '/' + bt.tn + '（把過去 3 小時當未來）</small></div></div>' +
    '<div class="card tbl"><div class="ch-hd"><b>平均絕對誤差（越小越好，綠色 = 較好）</b></div><table><thead><tr><th>變數</th><th>1 小時後 模型</th><th>1 小時後 不預測</th><th>3 小時後 模型</th><th>3 小時後 不預測</th></tr></thead><tbody>' +
    MV.map((v, j) => '<tr><td>' + v.n + '（' + v.u + '）</td>' + cell(bt.m1[j], bt.p1[j]) + cell(bt.m3[j], bt.p3[j]) + '</tr>').join('') + '</tbody></table>' +
    '<p class="note">參數：' + esc(pstr(bt.P)) + '。「不預測」= 假設 1／3 小時後和現在一樣。</p></div>' +
    '<div class="card"><div class="ch-hd"><b id="btTitle">--</b><button class="mini" data-png="btChart">存成圖片</button></div><div class="chips" id="btChips"></div><div class="cv tall"><canvas id="btChart"></canvas></div>' +
    '<div class="legend"><span>實線 = 實際值</span><span>點 = 3 小時前模型預測的值（畫在被預測的時間）</span></div></div>';
  $('btChips').innerHTML = MV.map(v => '<button class="chip' + (v.k === btVar ? ' on' : '') + '" data-k="' + v.k + '" style="color:' + v.c + '">' + v.n + '</button>').join('');
  $('btChips').querySelectorAll('.chip').forEach(b => b.onclick = () => { btVar = b.dataset.k; renderBt(); });
  const j = MV.findIndex(v => v.k === btVar), v = MV[j];
  $('btTitle').textContent = v.n + '：3 小時前的預測 vs 實際';
  const act = merged.filter(r => !r.flagged && r.v[v.k] != null).map(r => ({ x: r.t, y: r.v[v.k] }));
  const pr = bt.series.map(s => ({ x: s.T0 + 3 * 3600e3, y: s.pred3[j] }));
  chart('btChart', { type: 'line', data: { datasets: [
    { label: '實際', data: act, borderColor: v.c, borderWidth: 1.5 },
    { label: '模型預測（3 小時前做的）', type: 'scatter', data: pr, backgroundColor: '#e2e8f0', pointRadius: 2.5 }] },
    options: baseOpts({ scales: { x: timeAxis(act[0].x, act[act.length - 1].x), y: { grid: GRID, ticks: TICK } } }) });
}

// 合併的資料變了 → 回測結果作廢
const _renderAll = renderAll;
renderAll = function (mds) { _renderAll(mds); prep = null; tune = null; wzStatus(); if (bt) { bt = null; $('btOut').className = 'empty'; $('btOut').innerHTML = '資料變了，請重新按「自動調整」'; } };
// ---------- 調模型：步驟狀態 ----------
function wzStatus() {
  const n = merged.filter(r => !r.flagged).length;
  const h = merged.length ? (merged[merged.length - 1].t - merged[0].t) / 3600e3 : 0;
  const c = $('s1csv'), m = $('s1m');
  if (c) { c.textContent = n ? files.length + ' 個檔案・' + n + ' 筆・約 ' + h.toFixed(1) + ' 小時' + (h < 48 ? '（少於 2 天，結果僅供參考）' : '') : '還沒放'; c.className = n ? 'ok' : ''; }
  if (m) { m.textContent = model ? model.name + '（' + (model.made || '時間未知') + '）' : '還沒放（可以跳過，但第 2 步需要它）'; m.className = model ? 'ok' : ''; }
  const done = [!!n, !!model, !!bt, !!(tune && tune.top[0])];
  done.forEach((d, i) => { const w = $('wz' + (i + 1)); if (w) w.classList.toggle('done', d); const li = document.querySelector('#wzOv li[data-s="' + (i + 1) + '"]'); if (li) li.classList.toggle('done', d); });
}
// ---------- 兩種模式 ----------
function setMode(md, noScroll) {
  document.body.dataset.mode = md;
  document.querySelectorAll('.modes button').forEach(b => b.classList.toggle('on', b.dataset.mode === md));
  if (!noScroll) scrollTo(0, 0);
  if (md === 'model' && MXI) setTimeout(() => MXI.draw(), 30);
  try { history.replaceState(null, '', md === 'model' ? '#model' : location.pathname); } catch (e) {}
}
document.querySelectorAll('.modes button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
setMode(/^#(model|wz\d)/.test(location.hash) ? 'model' : 'data', true);
renderModel();

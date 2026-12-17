// model.js — 「模型」區：匯入 ESP32 匯出的 model.json／model_history.csv，重算驗證係數，並用 CSV 做回測
// 算法和 ESP32 的 predict.cpp 一模一樣（改那邊要記得改這裡）
'use strict';

const MV = [
  { k: 'temp',  n: '溫度',       u: '°C',  d: 2, c: '#fb923c' },
  { k: 'hum',   n: '濕度',       u: '%',   d: 1, c: '#38bdf8' },
  { k: 'press', n: '海平面氣壓', u: 'hPa', d: 2, c: '#a78bfa' },
];
const CN = ['a', 'b', 'c1', 'c2', 'c3', 'c4'];
const BIN_S = 300, NBIN = 288, MIN_BINS = 36, FULL_SPAN_H = 12, STEP_MIN = 15, STEPS = 12;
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
function fit(pts, full) {
  if (pts.length < MIN_BINS) return null;
  const tau = full ? 12 : 3, nf = full ? 6 : 2;
  const A = Array.from({ length: nf }, () => new Array(nf).fill(0)), b = new Array(nf).fill(0);
  let ws = 0;
  pts.forEach(([t, y]) => {
    const w = Math.exp(t / tau), f = feats(t, full);
    for (let r = 0; r < nf; r++) { b[r] += w * f[r] * y; for (let c = 0; c < nf; c++) A[r][c] += w * f[r] * f[c]; }
    ws += w;
  });
  for (let r = 1; r < nf; r++) A[r][r] += 1e-3 * ws;
  const coef = solve(A, b);
  if (!coef) return null;
  const rmse = Math.sqrt(mean(pts.map(([t, y]) => (y - modelAt(coef, full, t)) ** 2)));
  return { coef, rmse };
}
function modelAt(coef, full, t) {
  if (!full && t > 0) t = 0.75 * (1 - Math.exp(-t / 0.75));   // 阻尼趨勢
  const f = feats(t, full);
  return coef.reduce((s, c, i) => s + c * f[i], 0);
}
function predict(coef, full, now, tH) {
  const bias = now - modelAt(coef, full, 0);
  return modelAt(coef, full, tH) + bias * Math.exp(-tH / 2);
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
      if (/\.json$/i.test(f.name)) model = readModel(t, f.name);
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
$('mSample').onclick = async () => {
  try {
    model = readModel(await (await fetch('sample/model.json')).text(), '範例：model.json');
    mhist = readHistory(await (await fetch('sample/model_history.csv')).text());
  } catch (e) { alert('範例載入失敗：' + e.message); }
  renderModel();
};

// ---------- 畫面 ----------
function hoursAxis(min, max) {
  return { type: 'linear', min, max, grid: GRID, ticks: { ...TICK, stepSize: max - min > 12 ? 3 : 1, callback: v => v === 0 ? '現在' : (v > 0 ? '+' : '') + v + ' 時' } };
}
function renderModel() {
  const box = $('mOut');
  if (!model) { box.className = 'empty'; box.innerHTML = '匯入 ESP32 網頁「預測 → 匯出模型」下載的 model.json（係數紀錄 model_history.csv 也可以一起放）'; renderHist(); return; }
  const m = model, full = m.full, made = m.made || '（ESP32 當時沒有正確時間）';
  const madeMs = m.made ? parseTime(m.made).ms : null;
  // 1. 重算
  const re = {};
  MV.forEach(v => {
    const pts = m.train.t.map((t, i) => [t, m.train[v.k][i]]).filter(p => p[1] != null);
    re[v.k] = fit(pts, full);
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
  MV.forEach(v => { const r = re[v.k]; if (!r) return; m.vars[v.k].pred.forEach((p, k) => { pdMax = Math.max(pdMax, Math.abs(predict(r.coef, full, m.vars[v.k].now, (k + 1) * STEP_MIN / 60) - p)); }); });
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
  for (let t = t0; t <= 0.001; t += 0.25) fitLine.push({ x: t, y: modelAt(esp.coef, full, t) });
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
function binsAt(rows, i0, T0) {                // rows 依時間排序；i0 = T0 那一筆的索引
  const B = Array.from({ length: NBIN }, () => ({ s: [0, 0, 0], n: [0, 0, 0] }));
  for (let i = i0; i >= 0; i--) {
    const ago = (T0 - rows[i].t) / 1000;
    if (ago >= NBIN * BIN_S) break;
    const b = B[Math.floor(ago / BIN_S)];
    MV.forEach((v, j) => { const y = rows[i].v[v.k]; if (y != null) { b.s[j] += y; b.n[j]++; } });
  }
  return B;
}
function actual(rows, T, j) {                    // T 前後 150 秒的平均
  let lo = 0, hi = rows.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid].t < T - 150e3) lo = mid + 1; else hi = mid; }
  let s = 0, n = 0;
  for (let i = lo; i < rows.length && rows[i].t <= T + 150e3; i++) { const y = rows[i].v[MV[j].k]; if (y != null) { s += y; n++; } }
  return n ? s / n : null;
}
function backtest(stepMin) {
  const rows = merged.filter(r => !r.flagged);
  if (rows.length < 300) return { err: '資料太少：至少要幾個小時的 1 分鐘紀錄' };
  const out = { n1: 0, n3: 0, m1: [0, 0, 0], p1: [0, 0, 0], m3: [0, 0, 0], p3: [0, 0, 0], tm: 0, tp: 0, tn: 0, series: [], fullN: 0 };
  const first = rows[0].t, last = rows[rows.length - 1].t;
  let i0 = 0;
  for (let T0 = first + 3 * 3600e3; T0 <= last - 3600e3; T0 += stepMin * 60e3) {
    while (i0 + 1 < rows.length && rows[i0 + 1].t <= T0) i0++;
    if (T0 - rows[i0].t > 300e3) continue;                     // 這時候沒資料（中斷）
    const B = binsAt(rows, i0, T0);
    let nb = 0, oldest = -1;
    B.forEach((b, i) => { if (b.n[2]) { nb++; oldest = i; } });
    if (nb < MIN_BINS) continue;
    const full = (oldest + 1) * BIN_S / 3600 >= FULL_SPAN_H;
    if (full) out.fullN++;
    const now = [], pred1 = [], pred3 = [];
    let ok = true;
    MV.forEach((v, j) => {
      const pts = []; B.forEach((b, i) => { if (b.n[j]) pts.push([-(i * BIN_S + BIN_S / 2) / 3600, b.s[j] / b.n[j]]); });
      const f = fit(pts, full), y0 = rows[i0].v[v.k];
      if (!f || y0 == null) { ok = false; return; }
      now[j] = y0; pred1[j] = predict(f.coef, full, y0, 1); pred3[j] = predict(f.coef, full, y0, 3);
    });
    if (!ok) continue;
    const a1 = [0, 1, 2].map(j => actual(rows, T0 + 3600e3, j)), a3 = [0, 1, 2].map(j => actual(rows, T0 + 3 * 3600e3, j));
    if (a1.every(x => x != null)) { out.n1++; for (let j = 0; j < 3; j++) { out.m1[j] += Math.abs(pred1[j] - a1[j]); out.p1[j] += Math.abs(now[j] - a1[j]); } }
    if (a3.every(x => x != null)) {
      out.n3++; for (let j = 0; j < 3; j++) { out.m3[j] += Math.abs(pred3[j] - a3[j]); out.p3[j] += Math.abs(now[j] - a3[j]); }
      const real = tend(a3[2] - now[2]), past = actual(rows, T0 - 3 * 3600e3, 2);
      out.tn++; if (tend(pred3[2] - now[2]) === real) out.tm++;
      if (past != null && tend(now[2] - past) === real) out.tp++;
    }
    out.series.push({ T0, now, pred3, a3, full });
  }
  ['m1', 'p1'].forEach(k => out[k] = out[k].map(x => out.n1 ? x / out.n1 : null));
  ['m3', 'p3'].forEach(k => out[k] = out[k].map(x => out.n3 ? x / out.n3 : null));
  return out;
}
$('btRun').onclick = () => {
  if (!merged.length) { $('btOut').className = 'empty'; $('btOut').innerHTML = '先在最上面「檔案」載入 CSV 長期紀錄'; return; }
  $('btOut').className = 'empty'; $('btOut').innerHTML = '計算中…';
  setTimeout(() => { bt = backtest(+$('btStep').value); renderBt(); }, 30);
};
function renderBt() {
  const box = $('btOut');
  if (!bt) return;
  if (bt.err) { box.className = 'empty'; box.innerHTML = esc(bt.err); return; }
  if (!bt.series.length) { box.className = 'empty'; box.innerHTML = '找不到可以回測的時間點：要有連續 4 小時以上的資料'; return; }
  box.className = '';
  const cell = (m, p) => m == null ? '<td>--</td><td>--</td>' : '<td' + (m <= p ? ' style="color:var(--ok);font-weight:700"' : '') + '>' + m.toFixed(3) + '</td><td' + (p < m ? ' style="color:var(--ok);font-weight:700"' : '') + '>' + p.toFixed(3) + '</td>';
  const pct = (a, n) => n ? Math.round(a / n * 100) + '%' : '--';
  box.innerHTML = '<div class="kpis"><div class="kpi"><span>建模次數</span><b>' + bt.series.length + '</b><small>其中完整模型 ' + bt.fullN + ' 次</small></div>' +
    '<div class="kpi"><span>對答案（1／3 小時）</span><b>' + bt.n1 + '／' + bt.n3 + '</b><small>次</small></div>' +
    '<div class="kpi"><span>氣壓趨勢猜中：模型</span><b>' + pct(bt.tm, bt.tn) + '</b><small>' + bt.tm + '/' + bt.tn + '（預測的未來 3 小時）</small></div>' +
    '<div class="kpi"><span>氣壓趨勢猜中：MSP430 做法</span><b>' + pct(bt.tp, bt.tn) + '</b><small>' + bt.tp + '/' + bt.tn + '（把過去 3 小時當未來）</small></div></div>' +
    '<div class="card tbl"><div class="ch-hd"><b>平均絕對誤差（越小越好，綠色 = 較好）</b></div><table><thead><tr><th>變數</th><th>1 小時後 模型</th><th>1 小時後 不預測</th><th>3 小時後 模型</th><th>3 小時後 不預測</th></tr></thead><tbody>' +
    MV.map((v, j) => '<tr><td>' + v.n + '（' + v.u + '）</td>' + cell(bt.m1[j], bt.p1[j]) + cell(bt.m3[j], bt.p3[j]) + '</tr>').join('') + '</tbody></table>' +
    '<p class="note">「不預測」= 假設 1／3 小時後和現在一樣。模型誤差比它小，才代表預測有用。資料不到 12 小時的時間點只用趨勢，通常比較差；建議載入 24 小時以上的資料。</p></div>' +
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
renderAll = function (mds) { _renderAll(mds); if (bt) { bt = null; $('btOut').className = 'empty'; $('btOut').innerHTML = '資料變了，請重新按「開始回測」'; } };
renderModel();

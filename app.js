// app.js — 氣象站資料分析（純前端，資料不離開瀏覽器）
'use strict';
const $ = id => document.getElementById(id);
const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- 欄位定義與驗證規則 ----------
// lo/hi：合理範圍；jump：相鄰兩筆（1 分鐘）最多可以差多少；stuck：連續 1 小時完全不變要警告
const COLS = {
  temp_C:       { k: 'temp',  n: '溫度',            u: '°C',  d: 2, c: '#fb923c', lo: -40, hi: 85,   jump: 2,    stuck: true },
  humidity_pct: { k: 'hum',   n: '濕度',            u: '%',   d: 1, c: '#38bdf8', lo: 0,   hi: 100,  jump: 10,   stuck: true },
  pressure_hPa: { k: 'press', n: '海平面氣壓',      u: 'hPa', d: 2, c: '#a78bfa', lo: 870, hi: 1085, jump: 2,    stuck: true },
  wind_mps:     { k: 'wind',  n: '風速',            u: 'm/s', d: 2, c: '#2dd4bf', lo: 0,   hi: 60,   jump: 20 },
  msp_vcc_V:    { k: 'vcc',   n: 'MSP430 供電',     u: 'V',   d: 3, c: '#4ade80', lo: 3.0, hi: 3.6,  jump: 0.15 },
  msp_chip_C:   { k: 'chip',  n: 'MSP430 晶片溫度', u: '°C',  d: 1, c: '#f472b6', lo: -40, hi: 85,   jump: 5 },
};
const KEYS = Object.values(COLS).map(c => c.k);
const BY_KEY = Object.fromEntries(Object.values(COLS).map(c => [c.k, c]));

// ---------- 小工具 ----------
const pad2 = n => String(n).padStart(2, '0');
const fmtT = ms => { const d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
const fmtD = ms => { const d = new Date(ms); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); };
const fmtFull = ms => fmtD(ms) + ' ' + new Date(ms).toTimeString().slice(0, 8);
const fmtDur = s => { s = Math.round(s); return s >= 86400 ? (s / 86400).toFixed(1) + ' 天' : s >= 3600 ? (s / 3600).toFixed(1) + ' 小時' : s >= 60 ? Math.round(s / 60) + ' 分' : s + ' 秒'; };
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const sd = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };
const median = a => { const s = [...a].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const fix = (v, d) => v == null || isNaN(v) ? '-' : v.toFixed(d);
function corr(a, b) {
  const p = a.map((x, i) => [x, b[i]]).filter(([x, y]) => x != null && y != null);
  if (p.length < 3) return null;
  const mx = mean(p.map(q => q[0])), my = mean(p.map(q => q[1]));
  let sxy = 0, sxx = 0, syy = 0;
  p.forEach(([x, y]) => { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; });
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}
// 氣象公式
const dewPt = (t, h) => { if (t == null || h == null || h <= 0) return null; const a = 17.62, b = 243.12, g = Math.log(h / 100) + a * t / (b + t); return b * g / (a - g); };
const feels = (t, h, w) => t == null || h == null ? null : t + 0.33 * (h / 100 * 6.105 * Math.exp(17.27 * t / (237.7 + t))) - 0.70 * (w || 0) - 4.00;

// ---------- 讀 CSV ----------
const files = [];          // {name, rows:[{t, v:{temp..}, ln}], lines, header, check}
let merged = [];           // 所有檔案合併後（依時間、去重複）

function parseTime(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec((s || '').trim());
  if (!m) return null;
  const d = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  return isNaN(d) ? null : { ms: +d, year: +m[1] };
}

function parseCsv(name, text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2 || !/^time\s*,/i.test(lines[0])) throw new Error('第一行要是 time,temp_C,…（這個網站只看得懂氣象站下載的 CSV）');
  const header = lines[0].split(',').map(s => s.trim());
  const rows = [], badLines = [], badYear = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    const t = parseTime(p[0]);
    if (!t || p.length < 2) { badLines.push(i + 1); continue; }
    if (t.year < 2024 || t.year > 2099) { badYear.push([i + 1, t.year]); continue; }
    const v = {};
    header.forEach((h, k) => {
      const c = COLS[h];
      if (!k || !c) return;
      const x = p[k] === undefined || p[k].trim() === '' ? null : Number(p[k]);
      v[c.k] = x == null || isNaN(x) ? null : x;
    });
    rows.push({ t: t.ms, v, ln: i + 1, src: name });
  }
  return { name, rows, lines, header, badLines, badYear };
}

// ---------- 驗證 ----------
function validate(ds) {
  const rows = ds.rows, n = rows.length, checks = [], flags = new Set(), colFlags = {};
  let score = 100;
  const add = (lv, title, detail, pen) => { checks.push({ lv, title, detail }); score -= pen || 0; };
  if (!n) return { score: 0, checks: [{ lv: 'bad', title: '沒有可以讀的資料', detail: '' }], flags, colFlags, stats: {}, n: 0 };

  if (ds.badLines.length) add('bad', '有 ' + ds.badLines.length + ' 行格式錯誤', '第 ' + ds.badLines.slice(0, 8).join('、') + ' 行' + (ds.badLines.length > 8 ? '…' : ''), Math.min(20, ds.badLines.length));
  else add('ok', '格式正確', '每一行都讀得懂', 0);
  if (ds.badYear.length) add('bad', '有 ' + ds.badYear.length + ' 筆年份不合理（已略過）', '例如第 ' + ds.badYear[0][0] + ' 行是 ' + ds.badYear[0][1] + ' 年，通常是 RTC 讀錯', Math.min(20, ds.badYear.length * 2));

  // 時間
  const dts = [];
  let back = 0, dup = 0;
  for (let i = 1; i < n; i++) { const d = (rows[i].t - rows[i - 1].t) / 1000; if (d < 0) back++; else if (d === 0) dup++; dts.push(d); }
  const cnt = {};
  dts.filter(d => d > 0).forEach(d => cnt[d] = (cnt[d] || 0) + 1);
  const step = +Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || 60;
  // 合併多個檔案時，檔案和檔案之間本來就有空檔（例如白天沒開），那種不算中斷
  const gaps = [], between = [];
  for (let i = 1; i < n; i++) if (dts[i - 1] > step * 1.5) (rows[i].src !== rows[i - 1].src ? between : gaps).push({ at: rows[i - 1].t, len: dts[i - 1] });
  const span = (rows[n - 1].t - rows[0].t) / 1000, betweenS = between.reduce((a, g) => a + g.len, 0);
  const expect = Math.round((span - betweenS) / step) + 1 + between.length, cover = Math.min(100, n / expect * 100);
  if (back || dup) add('bad', '時間順序有問題', [back ? '倒退 ' + back + ' 次' : '', dup ? '重複 ' + dup + ' 筆' : ''].filter(Boolean).join('、'), Math.min(15, (back + dup) * 2));
  if (gaps.length) add(cover < 95 ? 'bad' : 'warn', '有 ' + gaps.length + ' 段資料中斷',
    '最長 ' + fmtDur(Math.max(...gaps.map(g => g.len))) + '；' + gaps.slice(0, 3).map(g => fmtT(g.at) + ' 起 ' + fmtDur(g.len)).join('、') + (gaps.length > 3 ? '…' : ''), Math.min(25, gaps.length * 2));
  else add('ok', '時間連續、沒有中斷', '每 ' + fmtDur(step) + ' 一筆，共 ' + n + ' 筆', 0);
  if (between.length) add('ok', '檔案之間有 ' + between.length + ' 段空檔（不扣分）', between.map(g => fmtT(g.at) + ' 起 ' + fmtDur(g.len)).join('、'), 0);

  // 每個數值
  const stats = {};
  KEYS.forEach(k => {
    const R = BY_KEY[k], ys = rows.map(r => r.v[k] === undefined ? null : r.v[k]), ok = ys.filter(y => y != null);
    colFlags[k] = new Set();
    if (!ds.header.some(h => COLS[h] && COLS[h].k === k)) return;
    if (!ok.length) { add('warn', R.n + '：整欄沒有資料', '可能是舊版程式寫的紀錄', 0); return; }
    let oor = 0, jump = 0, spike = 0, stuck = 0, run = 1;
    const noise = [];
    ys.forEach((y, i) => {
      if (y == null) return;
      if (y < R.lo || y > R.hi) { oor++; colFlags[k].add(i); }
      const prevOk = i > 0 && ys[i - 1] != null && dts[i - 1] <= step * 1.5;
      if (prevOk && Math.abs(y - ys[i - 1]) > R.jump) { jump++; colFlags[k].add(i); }
      if (i > 0 && i < n - 1 && ys[i - 1] != null && ys[i + 1] != null) {
        const a = y - ys[i - 1], b = y - ys[i + 1];
        if (a * b > 0 && Math.min(Math.abs(a), Math.abs(b)) > R.jump / 2 && Math.abs(ys[i - 1] - ys[i + 1]) < R.jump / 4) { spike++; colFlags[k].add(i); }
        noise.push(y - (ys[i - 1] + ys[i + 1]) / 2);
      }
      if (i > 0 && y === ys[i - 1]) { run++; if (R.stuck && run === 61) stuck++; } else run = 1;
    });
    // 「跟前後平均的差」的標準差 × √(2/3) ≈ 單筆白雜訊的標準差
    const nz = noise.length ? Math.sqrt(mean(noise.map(x => x * x))) * Math.sqrt(2 / 3) : 0;
    stats[k] = { min: Math.min(...ok), max: Math.max(...ok), avg: mean(ok), med: median(ok), sd: sd(ok), nz, n: ok.length, miss: ys.length - ok.length };
    const probs = [];
    if (oor) probs.push('超出合理範圍 ' + oor + ' 筆（' + R.lo + '～' + R.hi + ' ' + R.u + '）');
    if (jump) probs.push('突然跳動 ' + jump + ' 次（相鄰兩筆差超過 ' + R.jump + ' ' + R.u + '）');
    if (spike) probs.push('單點突波 ' + spike + ' 個');
    if (stuck) probs.push('連續 1 小時完全不變 ' + stuck + ' 次（感測器可能卡住）');
    if (stats[k].miss) probs.push('空白 ' + stats[k].miss + ' 筆');
    if (probs.length) add(oor || spike > n * 0.01 ? 'bad' : 'warn', R.n + '：' + probs.length + ' 種狀況', probs.join('；'), Math.min(15, oor * 2 + jump + Math.ceil(spike / Math.max(1, n / 500)) * 2 + stuck * 5));
    else add('ok', R.n + '：正常', '範圍 ' + fix(stats[k].min, R.d) + '～' + fix(stats[k].max, R.d) + ' ' + R.u + '，雜訊約 ±' + fix(nz, R.d) + ' ' + R.u, 0);
    colFlags[k].forEach(i => flags.add(i));
  });

  // 物理一致性：露點不能高於氣溫、濕度 100% 時露點應等於氣溫（只在有溫濕度時）
  if (stats.temp && stats.hum) {
    const dpBad = rows.filter(r => { const dp = dewPt(r.v.temp, r.v.hum); return dp != null && dp > r.v.temp + 0.05; }).length;
    if (dpBad) add('bad', '露點高於氣溫 ' + dpBad + ' 筆', '物理上不可能，表示溫度或濕度讀錯', Math.min(10, dpBad));
    else add('ok', '物理一致性正常', '露點都不高於氣溫', 0);
  }
  return { score: Math.max(0, Math.round(score)), checks, flags, colFlags, stats, n, step, span, cover, gaps, first: rows[0].t, last: rows[n - 1].t };
}

// ---------- 合併 ----------
function rebuild() {
  const all = files.filter(f => f.on).flatMap(f => f.rows.map((r, i) => ({ ...r, flagged: f.check.flags.has(i) })));
  all.sort((a, b) => a.t - b.t);
  merged = [];
  all.forEach(r => { if (!merged.length || merged[merged.length - 1].t !== r.t) merged.push(r); });
  const mds = { name: '全部合併', rows: merged, header: Object.keys(COLS), badLines: [], badYear: [] };
  mds.check = merged.length ? validate(mds) : null;
  renderAll(mds);
}

// ---------- 畫面 ----------
const charts = {};
function chart(id, cfg) {
  if (!window.Chart) return;
  if (charts[id]) charts[id].destroy();
  charts[id] = new Chart($(id), cfg);
}
const GRID = { color: '#24314d' }, TICK = { color: '#8b9ab4', font: { size: 11 } };
function timeAxis(min, max) {
  return { type: 'linear', min, max, grid: GRID, ticks: { ...TICK, maxTicksLimit: 6, callback: v => fmtT(v) } };
}
function baseOpts(extra) {
  return Object.assign({
    responsive: true, maintainAspectRatio: false, animation: false, parsing: false, normalized: true,
    interaction: { mode: 'nearest', axis: 'x', intersect: false },
    plugins: { legend: { labels: { color: '#cbd5e1', boxWidth: 12 } }, decimation: { enabled: true, algorithm: 'min-max' },
      tooltip: { callbacks: { title: it => it.length ? fmtFull(it[0].parsed.x) : '' } } },
    elements: { point: { radius: 0 } },
  }, extra);
}
function movAvg(pts, w) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const s = pts.slice(Math.max(0, i - (w >> 1)), i + (w >> 1) + 1).filter(p => p.y != null);
    out.push({ x: pts[i].x, y: s.length ? mean(s.map(p => p.y)) : null });
  }
  return out;
}

function renderFiles() {
  const fl = $('fileList');
  if (!files.length) { fl.innerHTML = ''; return; }
  fl.innerHTML = '<div class="card">' + files.map((f, i) => {
    const c = f.check, col = c.score >= 90 ? 'var(--ok)' : c.score >= 70 ? 'var(--warn)' : 'var(--bad)';
    return '<div class="file"><div class="sc" style="color:' + col + '">' + c.score + '</div><div class="meta"><b>' + esc(f.name) + '</b><span>' +
      (c.n ? fmtT(c.first) + ' → ' + fmtT(c.last) + '・' + c.n + ' 筆・完整度 ' + c.cover.toFixed(1) + '%' : '沒有資料') + '</span></div>' +
      '<button data-tog="' + i + '">' + (f.on ? '合併中' : '未合併') + '</button><button data-del="' + i + '">移除</button></div>';
  }).join('') + '</div>';
  fl.querySelectorAll('[data-tog]').forEach(b => b.onclick = () => { const f = files[+b.dataset.tog]; f.on = !f.on; renderFiles(); rebuild(); });
  fl.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { files.splice(+b.dataset.del, 1); renderFiles(); rebuild(); });
}

function renderCheckSel(mds) {
  const sel = $('ckSel'), cur = sel.value;
  sel.innerHTML = (mds.check ? '<option value="m">全部合併</option>' : '') + files.map((f, i) => '<option value="' + i + '">' + esc(f.name) + '</option>').join('');
  if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
  sel.onchange = () => renderCheck(sel.value === 'm' ? mds : files[+sel.value]);
  renderCheck(sel.value === 'm' || sel.value === '' ? mds : files[+sel.value]);
}
function renderCheck(ds) {
  const out = $('ckOut');
  if (!ds || !ds.check) { out.className = 'empty'; out.innerHTML = '載入 CSV 後顯示'; return; }
  const c = ds.check, icon = { ok: '✓', warn: '!', bad: '✕' }, col = c.score >= 90 ? 'var(--ok)' : c.score >= 70 ? 'var(--warn)' : 'var(--bad)';
  out.className = '';
  out.innerHTML = '<div class="card score-box"><div class="score" style="color:' + col + '">' + c.score + '</div><div><b>' + esc(ds.name) + '</b><br><span class="note" style="margin:0">' +
    (c.n ? fmtT(c.first) + ' → ' + fmtT(c.last) + '（' + fmtDur(c.span) + '）・' + c.n + ' 筆・每 ' + fmtDur(c.step) + ' 一筆・完整度 ' + c.cover.toFixed(1) + '%' : '') + '</span></div></div>' +
    '<div class="card">' + c.checks.map(k => '<div class="ck"><i class="' + k.lv + '">' + icon[k.lv] + '</i><div><b>' + esc(k.title) + '</b><span>' + esc(k.detail) + '</span></div></div>').join('') + '</div>' +
    '<p class="note">分數從 100 開始扣：格式錯、年份錯、時間中斷或倒退、超出範圍、突然跳動、單點突波、長時間不變、露點高於氣溫都會扣分。「雜訊」是每一筆跟前後兩筆平均的差，代表感測器本身的跳動。</p>';
}

let serKey = 'temp';
function renderSeries() {
  const has = KEYS.filter(k => merged.some(r => r.v[k] != null));
  $('serChips').innerHTML = has.map(k => '<button class="chip' + (k === serKey ? ' on' : '') + '" data-k="' + k + '" style="color:' + BY_KEY[k].c + '">' + BY_KEY[k].n + '</button>').join('');
  $('serChips').querySelectorAll('.chip').forEach(b => b.onclick = () => { serKey = b.dataset.k; renderSeries(); });
  if (!merged.length) return;
  const R = BY_KEY[serKey], pts = merged.map(r => ({ x: r.t, y: r.v[serKey] ?? null })), mn = merged[0].t, mx = merged[merged.length - 1].t;
  const fl = merged.map((r, i) => r.flagged && r.v[serKey] != null ? { x: r.t, y: r.v[serKey] } : null).filter(Boolean);
  $('serTitle').textContent = R.n + '（' + R.u + '）';
  chart('serChart', { type: 'line', data: { datasets: [
    { label: '原始', data: pts, borderColor: R.c + '66', borderWidth: 1, spanGaps: 180000 },
    { label: '10 筆平均', data: movAvg(pts, 10), borderColor: R.c, borderWidth: 2.2, spanGaps: 180000 },
    { label: '標記', type: 'scatter', data: fl, backgroundColor: '#f87171', pointRadius: 3.5 }] },
    options: baseOpts({ scales: { x: timeAxis(mn, mx), y: { grid: GRID, ticks: TICK } } }) });
  const dew = merged.map(r => ({ x: r.t, y: dewPt(r.v.temp, r.v.hum) }));
  chart('dewChart', { type: 'line', data: { datasets: [
    { label: '溫度', data: merged.map(r => ({ x: r.t, y: r.v.temp ?? null })), borderColor: '#fb923c', borderWidth: 1.6 },
    { label: '露點', data: dew, borderColor: '#60a5fa', borderWidth: 1.6, borderDash: [5, 3] }] },
    options: baseOpts({ scales: { x: timeAxis(mn, mx), y: { grid: GRID, ticks: TICK } } }) });
  chart('feelChart', { type: 'line', data: { datasets: [
    { label: '溫度', data: merged.map(r => ({ x: r.t, y: r.v.temp ?? null })), borderColor: '#fb923c', borderWidth: 1.6 },
    { label: '體感', data: merged.map(r => ({ x: r.t, y: feels(r.v.temp, r.v.hum, r.v.wind) })), borderColor: '#f43f5e', borderWidth: 1.6 }] },
    options: baseOpts({ scales: { x: timeAxis(mn, mx), y: { grid: GRID, ticks: TICK } } }) });
}

function renderStats(mds) {
  const c = mds.check;
  if (!c || !c.n) { $('kpis').innerHTML = ''; $('statTb').innerHTML = ''; return; }
  const st = c.stats, T = st.temp, H = st.hum, P = st.press;
  const k = (l, v, s) => '<div class="kpi"><span>' + l + '</span><b>' + v + '</b><small>' + (s || '') + '</small></div>';
  $('kpis').innerHTML = k('紀錄長度', fmtDur(c.span), c.n + ' 筆、' + files.filter(f => f.on).length + ' 個檔案') +
    k('資料品質', c.score + ' 分', '完整度 ' + c.cover.toFixed(1) + '%') +
    k('溫度範圍', T ? fix(T.min, 1) + '～' + fix(T.max, 1) + '°C' : '-', T ? '平均 ' + fix(T.avg, 2) + '°C' : '') +
    k('氣壓變化', P ? fix(P.max - P.min, 2) + ' hPa' : '-', P ? fix(P.min, 1) + '～' + fix(P.max, 1) : '');
  $('statTb').innerHTML = KEYS.filter(x => st[x]).map(x => { const R = BY_KEY[x], s = st[x];
    return '<tr><td>' + R.n + '（' + R.u + '）</td><td>' + fix(s.min, R.d) + '</td><td>' + fix(s.avg, R.d) + '</td><td>' + fix(s.med, R.d) + '</td><td>' + fix(s.max, R.d) + '</td><td>' + fix(s.sd, R.d) + '</td><td>±' + fix(s.nz, R.d) + '</td><td>' + s.n + '</td></tr>'; }).join('');

  // 每小時平均
  const hourAvg = key => { const b = Array.from({ length: 24 }, () => []); merged.forEach(r => { if (r.v[key] != null) b[new Date(r.t).getHours()].push(r.v[key]); }); return b.map(a => a.length ? mean(a) : null); };
  const hours = Array.from({ length: 24 }, (_, i) => i + '時');
  const catOpts = (y2) => ({ responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { labels: { color: '#cbd5e1', boxWidth: 12 } } },
    scales: Object.assign({ x: { grid: GRID, ticks: TICK }, y: { grid: GRID, ticks: TICK } }, y2 ? { y2: { position: 'right', grid: { display: false }, ticks: TICK } } : {}) });
  chart('hourP', { type: 'line', data: { labels: hours, datasets: [{ label: '平均氣壓 hPa', data: hourAvg('press'), borderColor: '#a78bfa', backgroundColor: '#a78bfa33', fill: true, tension: .3, spanGaps: true, pointRadius: 3 }] }, options: catOpts() });
  chart('hourTH', { type: 'line', data: { labels: hours, datasets: [
    { label: '溫度 °C', data: hourAvg('temp'), borderColor: '#fb923c', tension: .3, spanGaps: true, pointRadius: 3, yAxisID: 'y' },
    { label: '濕度 %', data: hourAvg('hum'), borderColor: '#38bdf8', tension: .3, spanGaps: true, pointRadius: 3, yAxisID: 'y2' }] }, options: catOpts(true) });

  // 溫度分布
  if (T) {
    const bins = 20, w = (T.max - T.min) / bins || 0.1, cnt = new Array(bins).fill(0);
    merged.forEach(r => { if (r.v.temp != null) cnt[Math.min(bins - 1, Math.floor((r.v.temp - T.min) / w))]++; });
    chart('histT', { type: 'bar', data: { labels: cnt.map((_, i) => (T.min + w * (i + .5)).toFixed(2)), datasets: [{ label: '筆數', data: cnt, backgroundColor: '#fb923c', borderRadius: 3 }] }, options: catOpts() });
  }
  // 散佈圖與相關係數
  const xs = merged.map(r => r.v.temp), ys = merged.map(r => r.v.hum);
  const rTH = corr(xs, ys);
  chart('scatTH', { type: 'scatter', data: { datasets: [{ label: '每筆', data: merged.filter(r => r.v.temp != null && r.v.hum != null).map(r => ({ x: r.v.temp, y: r.v.hum })), backgroundColor: '#38bdf899', pointRadius: 2 }] },
    options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false } },
      scales: { x: { title: { display: true, text: '溫度 °C', color: '#8b9ab4' }, grid: GRID, ticks: TICK }, y: { title: { display: true, text: '濕度 %', color: '#8b9ab4' }, grid: GRID, ticks: TICK } } } });
  $('corrNote').textContent = rTH == null ? '' : '相關係數 r = ' + rTH.toFixed(2) + (rTH < -0.5 ? '：溫度高時濕度明顯偏低（相對濕度本來就會隨溫度下降）' : rTH > 0.5 ? '：溫度高時濕度也偏高' : '：兩者關係不明顯');
  const ck = KEYS.filter(x => st[x] && st[x].sd > 0);
  $('corrTb').innerHTML = '<thead><tr><th></th>' + ck.map(x => '<th>' + BY_KEY[x].n + '</th>').join('') + '</tr></thead><tbody>' +
    ck.map(a => '<tr><td>' + BY_KEY[a].n + '</td>' + ck.map(b => { const r = corr(merged.map(q => q.v[a]), merged.map(q => q.v[b]));
      const col = r == null ? '' : r > 0 ? 'rgba(96,165,250,' + Math.abs(r) * .55 + ')' : 'rgba(248,113,113,' + Math.abs(r) * .55 + ')';
      return '<td style="background:' + col + '">' + (r == null ? '-' : r.toFixed(2)) + '</td>'; }).join('') + '</tr>').join('') + '</tbody>';

  // 每日統計
  const days = {};
  merged.forEach(r => { const d = fmtD(r.t); (days[d] = days[d] || []).push(r); });
  $('dayTb').innerHTML = Object.entries(days).map(([d, rs]) => {
    const g = k2 => rs.map(r => r.v[k2]).filter(v => v != null);
    const t = g('temp'), h = g('hum'), p = g('press'), w = g('wind');
    return '<tr><td>' + d + '</td><td>' + rs.length + '</td><td>' + (t.length ? Math.min(...t).toFixed(2) : '-') + '</td><td>' + (t.length ? Math.max(...t).toFixed(2) : '-') + '</td><td>' + (t.length ? mean(t).toFixed(2) : '-') +
      '</td><td>' + (h.length ? mean(h).toFixed(1) : '-') + '</td><td>' + (p.length ? Math.min(...p).toFixed(1) + '～' + Math.max(...p).toFixed(1) : '-') + '</td><td>' + (w.length ? Math.max(...w).toFixed(2) : '-') + '</td></tr>';
  }).join('');
}

let cmpKey = 'temp', cmpMode = 'tod';
const PALETTE = ['#fb923c', '#60a5fa', '#4ade80', '#f472b6', '#fbbf24', '#a78bfa', '#2dd4bf', '#f87171'];
function renderCompare() {
  const on = files.filter(f => f.rows.length);
  $('cmpChips').innerHTML = KEYS.map(k => '<button class="chip' + (k === cmpKey ? ' on' : '') + '" data-k="' + k + '" style="color:' + BY_KEY[k].c + '">' + BY_KEY[k].n + '</button>').join('');
  $('cmpChips').querySelectorAll('.chip').forEach(b => b.onclick = () => { cmpKey = b.dataset.k; renderCompare(); });
  $('cmpMode').querySelectorAll('.chip').forEach(b => { b.classList.toggle('on', b.dataset.m === cmpMode); b.onclick = () => { cmpMode = b.dataset.m; renderCompare(); }; });
  const R = BY_KEY[cmpKey];
  $('cmpTitle').textContent = R.n + '（' + R.u + '）・' + (cmpMode === 'tod' ? '橫軸：一天中的時刻' : '橫軸：從檔案開始經過幾小時');
  if (!on.length) return;
  const ds = on.map((f, i) => {
    const t0 = f.rows[0].t;
    const pts = f.rows.map(r => {
      const d = new Date(r.t);
      let x = cmpMode === 'tod' ? d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600 : (r.t - t0) / 3600000;
      return { x, y: r.v[cmpKey] ?? null };
    });
    if (cmpMode === 'tod') for (let k = 1; k < pts.length; k++) if (pts[k].x < pts[k - 1].x) pts.splice(k, 0, { x: pts[k].x, y: null }), k++;   // 過午夜斷開
    return { label: f.name, data: pts, borderColor: PALETTE[i % PALETTE.length], borderWidth: 1.6, spanGaps: false };
  });
  chart('cmpChart', { type: 'line', data: { datasets: ds }, options: baseOpts({
    plugins: { legend: { labels: { color: '#cbd5e1', boxWidth: 12 } }, tooltip: { callbacks: { title: it => it.length ? (cmpMode === 'tod' ? Math.floor(it[0].parsed.x) + ':' + pad2(Math.round(it[0].parsed.x % 1 * 60)) : it[0].parsed.x.toFixed(2) + ' 小時') : '' } } },
    scales: { x: { type: 'linear', min: cmpMode === 'tod' ? 0 : undefined, max: cmpMode === 'tod' ? 24 : undefined, grid: GRID, ticks: { ...TICK, stepSize: cmpMode === 'tod' ? 3 : undefined, callback: v => cmpMode === 'tod' ? v + '時' : v + 'h' } }, y: { grid: GRID, ticks: TICK } } }) });
  $('cmpTb').innerHTML = on.map(f => { const s = f.check.stats;
    return '<tr><td>' + esc(f.name) + '</td><td>' + f.check.n + '</td><td>' + fmtT(f.check.first) + ' → ' + fmtT(f.check.last) + '</td><td>' + f.check.score + '</td><td>' + fix(s.temp && s.temp.avg, 2) + '</td><td>' + fix(s.hum && s.hum.avg, 1) + '</td><td>' + fix(s.press && s.press.avg, 2) + '</td></tr>'; }).join('');
}

let lastMds = null;
function renderAll(mds) {
  lastMds = mds;
  const c = mds.check;
  $('sum').textContent = c && c.n ? files.length + ' 個檔案・' + c.n + ' 筆・' + c.score + ' 分' : '還沒有資料';
  renderFiles(); renderCheckSel(mds); renderSeries(); renderStats(mds); renderCompare();
}

// ---------- 載入 ----------
function addFile(name, text) {
  try {
    const ds = parseCsv(name, text);
    ds.check = validate(ds);
    ds.on = true;
    const i = files.findIndex(f => f.name === name);
    if (i >= 0) files[i] = ds; else files.push(ds);
  } catch (e) { alert(name + '：' + e.message); }
}
async function addFiles(list) {
  for (const f of list) addFile(f.name, await f.text());
  rebuild();
}
$('fileIn').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
const drop = $('drop');
['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => addFiles([...e.dataTransfer.files].filter(f => /\.csv$/i.test(f.name))));
$('loadSample').onclick = async () => { const r = await fetch('sample/2026-12-17_overnight.csv'); addFile('範例：2026-12-17 整夜', await r.text()); rebuild(); };

// ---------- 匯出 ----------
function download(name, data, type) {
  const a = document.createElement('a');
  a.href = typeof data === 'string' && data.startsWith('data:') ? data : URL.createObjectURL(new Blob([data], { type }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
}
function chartPng(id) {   // 圖片要有深色底，不然貼到文件裡看不到字
  const cv = $(id), c = document.createElement('canvas');
  c.width = cv.width; c.height = cv.height;
  const g = c.getContext('2d'); g.fillStyle = '#131c2e'; g.fillRect(0, 0, c.width, c.height); g.drawImage(cv, 0, 0);
  return c.toDataURL('image/png');
}
document.addEventListener('click', e => { const b = e.target.closest('[data-png]'); if (b && charts[b.dataset.png]) download(b.dataset.png + '.png', chartPng(b.dataset.png)); });
$('exAllPng').onclick = () => Object.keys(charts).forEach((id, i) => setTimeout(() => download(id + '.png', chartPng(id)), i * 300));
$('exClean').onclick = () => {
  if (!merged.length) return alert('還沒有資料');
  const head = 'time,' + Object.keys(COLS).join(',');
  const body = merged.filter(r => !r.flagged).map(r => fmtFull(r.t) + ',' + Object.values(COLS).map(c => r.v[c.k] == null ? '' : r.v[c.k]).join(','));
  download('weather_clean.csv', head + '\n' + body.join('\n') + '\n', 'text/csv');
};
$('exJson').onclick = () => {
  if (!lastMds || !lastMds.check) return alert('還沒有資料');
  const c = lastMds.check;
  download('weather_stats.json', JSON.stringify({ files: files.map(f => ({ name: f.name, rows: f.check.n, score: f.check.score })), score: c.score, rows: c.n,
    from: fmtFull(c.first), to: fmtFull(c.last), coverage: +c.cover.toFixed(2), stats: c.stats, checks: c.checks }, null, 2), 'application/json');
};
$('exReport').onclick = () => {
  if (!lastMds || !lastMds.check) return alert('還沒有資料');
  const c = lastMds.check, s = c.stats, lv = { ok: '✅', warn: '⚠️', bad: '❌' };
  let md = '# 氣象站資料分析報告\n\n';
  md += '- 檔案：' + files.filter(f => f.on).map(f => f.name).join('、') + '\n';
  md += '- 時間：' + fmtFull(c.first) + ' → ' + fmtFull(c.last) + '（' + fmtDur(c.span) + '）\n';
  md += '- 筆數：' + c.n + '（每 ' + fmtDur(c.step) + ' 一筆，完整度 ' + c.cover.toFixed(1) + '%）\n- 資料品質分數：**' + c.score + '**\n\n';
  md += '## 驗證結果\n\n' + c.checks.map(k => '- ' + lv[k.lv] + ' **' + k.title + '**：' + k.detail).join('\n') + '\n\n';
  md += '## 統計\n\n| 項目 | 最低 | 平均 | 中位數 | 最高 | 標準差 | 雜訊 |\n|---|---:|---:|---:|---:|---:|---:|\n';
  KEYS.filter(k => s[k]).forEach(k => { const R = BY_KEY[k], x = s[k]; md += '| ' + R.n + '（' + R.u + '） | ' + fix(x.min, R.d) + ' | ' + fix(x.avg, R.d) + ' | ' + fix(x.med, R.d) + ' | ' + fix(x.max, R.d) + ' | ' + fix(x.sd, R.d) + ' | ±' + fix(x.nz, R.d) + ' |\n'; });
  const r = corr(merged.map(q => q.v.temp), merged.map(q => q.v.hum));
  if (r != null) md += '\n溫度與濕度的相關係數 r = ' + r.toFixed(2) + '\n';
  md += '\n---\n由「氣象站資料分析」網站產生（' + fmtFull(Date.now()) + '）\n';
  download('weather_report.md', md, 'text/markdown');
};

// ---------- 導覽列：捲動時標示目前區塊 ----------
const links = [...document.querySelectorAll('nav a')];
const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) links.forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + e.target.id)); }), { rootMargin: '-130px 0px -60% 0px' });
document.querySelectorAll('section').forEach(s => io.observe(s));
renderAll({ check: null });

/* 模型圖解：一步一步用真實資料畫出 ESP32 的預測是怎麼來的（ESP32 網頁和驗證網站共用） */
function MX(root, opts) {
  opts = opts || {};
  const VARS = { temp: ['溫度', '°C', 2], hum: ['濕度', '%', 1], press: ['氣壓', 'hPa', 2] };
  const FALL = 'BDHORUVXZ', STEADY = 'ABEKNPSWXZ', RISE = 'ABBCFGIJLMMQT';
  const ZT = ['晴朗穩定', '晴天', '轉晴', '晴，漸不穩定', '晴，偶有陣雨', '大致晴，轉好', '大致晴，先有陣雨', '大致晴，晚點陣雨', '先陣雨後轉好', '多變，漸好轉', '大致晴，可能陣雨', '不穩，稍後轉晴', '不穩，可能轉好', '陣雨，偶有陽光', '陣雨，漸不穩定', '多變，有些雨', '不穩，短暫放晴', '不穩，稍後下雨', '不穩，有些雨', '大多很不穩定', '偶有雨，變差', '時有雨，很不穩', '經常下雨', '下雨，很不穩定', '暴風雨，可能好轉', '暴風雨，大雨'];
  const STEPS = ['收集資料', '越新越重要', '畫出最貼近的線', '往後延長', '對齊現在', '變成天氣字母'];
  let m = null, v = 'press', step = 0;
  root.innerHTML =
    '<div class="mx-top"><div class="mx-vars">' + Object.keys(VARS).map(k => '<button data-v="' + k + '">' + VARS[k][0] + '</button>').join('') + '</div>' +
    '<div class="mx-steps">' + STEPS.map((s, i) => '<button data-s="' + i + '"><b>' + (i + 1) + '</b><span>' + s + '</span></button>').join('') + '</div></div>' +
    '<div class="mx-cv"><canvas></canvas></div>' +
    '<div class="mx-txt"></div>' +
    '<div class="mx-nav"><button data-n="-1">← 上一步</button><span class="mx-pos"></span><button data-n="1">下一步 →</button></div>';
  const cv = root.querySelector('canvas'), txt = root.querySelector('.mx-txt');
  root.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.v) { v = b.dataset.v; if (step === 5 && v !== 'press') step = 4; }
    if (b.dataset.s) { step = +b.dataset.s; if (step === 5) v = 'press'; }
    if (b.dataset.n) { step = Math.max(0, Math.min(5, step + +b.dataset.n)); if (step === 5) v = 'press'; }
    draw();
  });
  addEventListener('resize', () => draw());

  const f = (x, d) => (x == null || !isFinite(x)) ? '--' : x.toFixed(d);
  const sg = (x, d) => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(d);
  function css(n, d) { const s = getComputedStyle(root).getPropertyValue(n).trim(); return s || d; }
  function feats(t, full) { const r = [1, t]; if (full) { const a = 2 * Math.PI / 24, b = 2 * Math.PI / 12; r.push(Math.sin(a * t), Math.cos(a * t), Math.sin(b * t), Math.cos(b * t)); } return r; }
  function raw(c, t, full) { return feats(t, full).reduce((s, x, i) => s + x * (c[i] || 0), 0); }
  function info() {
    const P = m.params || {}, full = !!m.full, V = m.vars[v], c = V.coef, tau = full ? P.tauFull : P.tauTrend;
    const T = m.train.t, Y = m.train[v];
    const pts = []; for (let i = 0; i < T.length; i++) if (Y[i] != null) pts.push([T[i], Y[i], Math.exp(T[i] / tau)]);
    const teff = t => (!full && t > 0) ? P.damp * (1 - Math.exp(-t / P.damp)) : t;
    const model = t => raw(c, teff(t), full);
    const fin = t => model(t) + V.bias * Math.exp(-t / P.anchorH);
    return { P, full, V, c, tau, pts, model, fin, teff };
  }
  function zamb(p, tend) {
    let z, L;
    if (tend < 0) { z = Math.trunc((127000 - 12 * Math.round(p * 10)) / 1000); z = Math.max(1, Math.min(9, z)); L = FALL[z - 1]; }
    else if (tend === 0) { z = Math.trunc((144000 - 13 * Math.round(p * 10)) / 1000); z = Math.max(10, Math.min(19, z)); L = STEADY[z - 10]; }
    else { z = Math.trunc((185000 - 16 * Math.round(p * 10)) / 1000); z = Math.max(20, Math.min(32, z)); L = RISE[z - 20]; }
    return { z, L, txt: ZT[L.charCodeAt(0) - 65] };
  }

  function draw() {
    root.querySelectorAll('[data-v]').forEach(b => b.classList.toggle('on', b.dataset.v === v));
    root.querySelectorAll('[data-s]').forEach(b => b.classList.toggle('on', +b.dataset.s === step));
    root.querySelector('.mx-pos').textContent = (step + 1) + ' / 6';
    if (!m || !m.ok || !m.train || !m.vars || !m.vars[v]) { txt.innerHTML = '<p>模型還沒算出來（資料至少要 3 小時）。</p>'; const g = cv.getContext('2d'); g.clearRect(0, 0, cv.width, cv.height); return; }
    const I = info(), [vn, un, dg] = VARS[v], P = I.P;
    // 畫布
    const W = cv.clientWidth || 600, H = Math.round(Math.min(360, Math.max(230, W * 0.55))), dpr = devicePixelRatio || 1;
    cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + 'px';
    const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const C = { text: css('--text', '#e5e7eb'), sub: css('--sub', '#94a3b8'), line: css('--line', 'rgba(148,163,184,.25)'), acc: css('--mx-acc', '#38bdf8'), pred: css('--mx-pred', '#f59e0b'), dot: css('--mx-dot', '#cbd5e1') };
    const span = Math.min(m.spanH || 12, Math.max(6, I.tau * 4)), x0 = -span, x1 = 3.4;
    const vis = I.pts.filter(p => p[0] >= x0);
    let ys = vis.map(p => p[1]);
    if (step >= 2) for (let t = x0; t <= 0; t += .25) ys.push(I.model(t));
    if (step >= 3) [1, 2, 3].forEach(t => { ys.push(I.model(t)); ys.push(raw(I.c, t, I.full)); });
    if (step >= 4) { ys.push(I.V.now); [1, 3].forEach(t => ys.push(I.fin(t))); }
    let y0 = Math.min(...ys), y1 = Math.max(...ys); const pad = Math.max((y1 - y0) * .12, v === 'press' ? .3 : .1); y0 -= pad; y1 += pad;
    const L = 46, R = 12, Tp = 14, B = step === 1 ? 92 : 28;
    const X = t => L + (t - x0) / (x1 - x0) * (W - L - R), Y = y => Tp + (y1 - y) / (y1 - y0) * (H - Tp - B);
    g.font = '11px system-ui,sans-serif'; g.lineWidth = 1;
    const bg = css('--card', '#111a2e'), halo = (t, x, y) => { g.save(); g.lineWidth = 4; g.strokeStyle = bg; g.lineJoin = 'round'; g.strokeText(t, x, y); g.restore(); g.fillText(t, x, y); };
    // 未來區塊
    g.fillStyle = 'rgba(148,163,184,.08)'; g.fillRect(X(0), Tp, X(x1) - X(0), H - Tp - B);
    // 格線與刻度
    g.strokeStyle = C.line; g.fillStyle = C.sub; g.textAlign = 'right'; g.textBaseline = 'middle';
    for (let k = 0; k <= 4; k++) { const yy = y0 + (y1 - y0) * k / 4, py = Y(yy); g.beginPath(); g.moveTo(L, py); g.lineTo(W - R, py); g.stroke(); g.fillText(yy.toFixed(v === 'press' ? 1 : (v === 'hum' ? 0 : 1)), L - 5, py); }
    g.textAlign = 'center'; g.textBaseline = 'top';
    const stepH = span > 8 ? 2 : 1;
    for (let t = Math.ceil(x0 / stepH) * stepH; t <= 3; t += stepH) { const px = X(t); g.fillText(t === 0 ? '現在' : (t > 0 ? '+' : '') + t + 'h', px, H - B + 6); }
    g.strokeStyle = C.sub; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(X(0), Tp); g.lineTo(X(0), H - B); g.stroke(); g.setLineDash([]);
    g.textAlign = 'left'; g.fillStyle = C.sub; g.fillText('過去（實際量到）', L + 4, Tp + 2); g.textAlign = 'right'; g.fillText('未來', W - R - 4, Tp + 2);
    // 資料點
    vis.forEach(p => {
      const w = p[2]; let r = 2.2, a = .85;
      if (step === 1) { r = 1.5 + 3.5 * w; a = .15 + .85 * w; }
      else if (step >= 2) { a = .12 + .5 * w; r = 1.6 + 1.4 * w; }
      g.globalAlpha = a; g.fillStyle = C.dot; g.beginPath(); g.arc(X(p[0]), Y(p[1]), r, 0, 7); g.fill();
    });
    g.globalAlpha = 1;
    // 步驟 2：權重曲線
    if (step === 1) {
      const by = H - 8, bh = 40; g.strokeStyle = C.acc; g.lineWidth = 2; g.beginPath();
      for (let t = x0; t <= 0; t += .05) { const px = X(t), py = by - bh * Math.exp(t / I.tau); t === x0 ? g.moveTo(px, py) : g.lineTo(px, py); } g.stroke();
      g.fillStyle = C.acc; g.textAlign = 'left'; g.textBaseline = 'bottom'; g.fillText('權重：現在 = 1，越往前越小', L + 4, by - bh - 2);
      [I.tau, I.tau * 2].forEach(tt => { if (-tt < x0) return; const px = X(-tt), py = by - bh * Math.exp(-tt / I.tau); g.beginPath(); g.arc(px, py, 3, 0, 7); g.fill(); g.textAlign = 'center'; g.fillText(Math.round(Math.exp(-tt / I.tau) * 100) + '%', px, py - 4); });
      g.lineWidth = 1;
    }
    // 步驟 3：擬合線（過去）
    if (step >= 2) {
      g.strokeStyle = C.acc; g.lineWidth = 2.5; g.beginPath();
      for (let t = x0; t <= 0; t += .05) { const px = X(t), py = Y(I.model(t)); t === x0 ? g.moveTo(px, py) : g.lineTo(px, py); } g.stroke(); g.lineWidth = 1;
    }
    // 步驟 4：往後延長（直接延長 vs 變平）
    if (step >= 3) {
      if (!I.full) {
        g.strokeStyle = C.sub; g.setLineDash([2, 4]); g.lineWidth = 1.5; g.beginPath(); g.moveTo(X(0), Y(raw(I.c, 0, false))); g.lineTo(X(3), Y(raw(I.c, 3, false))); g.stroke();
        g.fillStyle = C.sub; g.textAlign = 'center'; g.textBaseline = 'bottom'; if (step === 3) halo('直接延長', X(1.6), Math.min(Y(raw(I.c, 1.6, false)), Y(I.model(1.6))) - 8);
      }
      g.setLineDash([6, 4]); g.strokeStyle = C.acc; g.lineWidth = 2.5; g.beginPath();
      for (let t = 0; t <= 3; t += .05) { const px = X(t), py = Y(I.model(t)); t === 0 ? g.moveTo(px, py) : g.lineTo(px, py); } g.stroke(); g.setLineDash([]); g.lineWidth = 1;
    }
    // 步驟 5：對齊現在 → 最後預測
    if (step >= 4) {
      g.strokeStyle = C.pred; g.lineWidth = 3; g.beginPath();
      for (let t = 0; t <= 3; t += .05) { const px = X(t), py = Y(I.fin(t)); t === 0 ? g.moveTo(px, py) : g.lineTo(px, py); } g.stroke(); g.lineWidth = 1;
      g.fillStyle = C.pred; g.beginPath(); g.arc(X(0), Y(I.V.now), 5, 0, 7); g.fill();
      const up1 = I.fin(1) <= I.fin(3);
      [1, 3].forEach(t => { g.beginPath(); g.arc(X(t), Y(I.fin(t)), 4.5, 0, 7); g.fill(); const above = t === 3 ? true : !up1; g.textAlign = t === 3 ? 'right' : 'center'; g.textBaseline = above ? 'bottom' : 'top'; halo((t === 1 ? '1h後 ' : '3h後 ') + f(I.fin(t), dg), X(t) + (t === 3 ? 4 : 0), Y(I.fin(t)) + (above ? -8 : 8)); });
      g.textAlign = 'right'; g.textBaseline = 'top'; halo('現在 ' + f(I.V.now, dg), X(0) - 6, Y(I.V.now) + 8);
    }
    // 文字
    const P1 = Math.round(Math.exp(-I.tau / I.tau) * 100), P2 = Math.round(Math.exp(-2 * I.tau / I.tau) * 100), P4 = Math.round(Math.exp(-4 * I.tau / I.tau) * 100);
    const n = I.pts.length, a = I.c[0], b = I.c[1], m0 = I.model(0), r3 = raw(I.c, 3, I.full), d3 = I.model(3), f1 = I.fin(1), f3 = I.fin(3);
    const h = [];
    if (step === 0) {
      h.push('<p class="mx-big">把最近 ' + f(m.spanH, 1) + ' 小時量到的' + vn + '，每 5 分鐘平均成一個點，共 <b>' + n + '</b> 個點。</p>');
      h.push('<p>每個點就是那 5 分鐘裡 MSP430 送來的所有量測值的平均（MSP430 每 0.5 秒送一次）。平均可以去掉雜訊。最多保留 24 小時（288 點）；不到 3 小時（36 點）就不預測。</p>');
      h.push('<p class="mx-k">圖上：灰點 = 每 5 分鐘的平均值。現在最新一點是 <b>' + f(I.pts[I.pts.length - 1][1], dg) + ' ' + un + '</b>。</p>');
    } else if (step === 1) {
      h.push('<p class="mx-big">越新的點越重要：權重 = e<sup>t/' + I.tau + '</sup>（t 是幾小時前，負數）。</p>');
      h.push('<ul><li>現在的點：權重 1（100%）</li><li>' + I.tau + ' 小時前：' + P1 + '%</li><li>' + (2 * I.tau) + ' 小時前：' + P2 + '%</li><li>' + (4 * I.tau) + ' 小時前：只剩 ' + P4 + '%</li></ul>');
      h.push('<p>所以模型主要是看<b>最近 ' + (2 * I.tau) + ' 小時左右</b>。天氣會變，太久以前的情況不一定代表現在。這個「記憶長度」' + I.tau + ' 小時就是參數 ' + (I.full ? 'tauFull' : 'tauTrend') + '，可以在管理頁或驗證網站調整。</p>');
      h.push('<p class="mx-k">圖上：點越大、越亮，權重越大。下面藍線是權重曲線。</p>');
    } else if (step === 2) {
      if (!I.full) {
        h.push('<p class="mx-big">找一條「離這些點最近」的直線：' + vn + ' = <b>' + f(a, dg) + '</b> ' + sg(b, 3) + ' × t</p>');
        h.push('<p>意思是：照最近的趨勢，' + vn + '每小時' + (b >= 0 ? '上升' : '下降') + ' <b>' + f(Math.abs(b), 3) + ' ' + un + '</b>。</p>');
        h.push('<p>為什麼只用直線？資料只有 ' + f(m.spanH, 1) + ' 小時，不滿 ' + P.fullSpanH + ' 小時，還看不出「白天熱、晚上冷」的週期，硬畫波浪會亂猜。滿 ' + P.fullSpanH + ' 小時後，會自動加上 24 小時和 12 小時兩種波浪。</p>');
      } else {
        h.push('<p class="mx-big">找一條「離這些點最近」的曲線：斜線 + 一天的波浪 + 半天的波浪。</p>');
        const A24 = Math.hypot(I.c[2], I.c[3]), A12 = Math.hypot(I.c[4], I.c[5]);
        h.push('<ul><li>斜線：每小時 ' + sg(b, 3) + ' ' + un + '</li><li>一天一次的波浪：上下 ±' + f(A24, 2) + ' ' + un + '</li><li>半天一次的波浪：上下 ±' + f(A12, 2) + ' ' + un + '</li></ul>');
      }
      h.push('<p>「最近」的意思：每個點到線的距離平方 × 權重，全部加起來最小（加權最小平方法）。ESP32 把它寫成 ' + (I.full ? '6×6' : '2×2') + ' 的方程組直接解出來，另外加一點點「煞車」（ridge ' + P.ridge + '），資料少時數字才不會亂飄。</p>');
      h.push('<p class="mx-k">這條線和實際點的平均差距：' + f(I.V.rmse, 3) + ' ' + un + '（越小代表線越貼合）。</p>');
    } else if (step === 3) {
      if (!I.full) {
        h.push('<p class="mx-big">把線往後延長 3 小時，但讓它慢慢變平。</p>');
        h.push('<p>直接照直線延長，3 小時後會是 ' + f(r3, dg) + ' ' + un + '（灰色虛線）。但短短幾小時的趨勢不一定會一直持續，所以讓趨勢像放開油門的車，慢慢停下來（參數 damp = ' + P.damp + ' 小時）：不管往後多久，最多只延長 ' + P.damp + ' 小時份的變化。</p>');
        h.push('<p class="mx-k">變平之後，3 小時後是 <b>' + f(d3, dg) + ' ' + un + '</b>（藍色虛線）。</p>');
      } else {
        h.push('<p class="mx-big">把曲線往後延長 3 小時。</p><p>資料滿 ' + P.fullSpanH + ' 小時，有日夜波浪可以參考，所以直接照曲線延長：3 小時後是 <b>' + f(d3, dg) + ' ' + un + '</b>（藍色虛線）。</p>');
      }
    } else if (step === 4) {
      const bias = I.V.bias, k1 = Math.exp(-1 / P.anchorH), k3 = Math.exp(-3 / P.anchorH);
      h.push('<p class="mx-big">預測要從「現在真的量到的值」出發。</p>');
      h.push('<p>現在實際是 <b>' + f(I.V.now, dg) + '</b>，線在現在的位置是 ' + f(m0, dg) + '，差了 <b>' + sg(bias, dg + 1) + ' ' + un + '</b>。先把這個差補回去，再讓它慢慢消失（參數 anchorH = ' + P.anchorH + ' 小時）：1 小時後還補 ' + Math.round(k1 * 100) + '%，3 小時後補 ' + Math.round(k3 * 100) + '%。剛開始相信實測值，越往後越相信線。</p>');
      h.push('<table class="mx-tb"><tr><th></th><th>線的值</th><th>補回</th><th>預測</th></tr>' + [1, 3].map(t => '<tr><td>' + t + ' 小時後</td><td>' + f(I.model(t), dg) + '</td><td>' + sg(bias * Math.exp(-t / P.anchorH), dg + 1) + '</td><td><b>' + f(I.fin(t), dg) + '</b></td></tr>').join('') + '</table>');
      h.push('<p class="mx-k">圖上：橘線就是最後的預測。1 小時、3 小時後到了，會拿真的量到的值來對答案（「準不準」區）。</p>');
    } else {
      const now = I.V.now, p3 = I.fin(3), dp = p3 - now, tend = dp >= 1.6 ? 1 : dp <= -1.6 ? -1 : 0, Z = zamb(now, tend);
      const fm = tend < 0 ? ['127', '0.12'] : tend === 0 ? ['144', '0.13'] : ['185', '0.16'];
      h.push('<p class="mx-big">用預測的氣壓變化，查和 MSP430 同一張 Zambretti 表。</p>');
      h.push('<ol><li>3 小時後 − 現在 = ' + f(p3, 2) + ' − ' + f(now, 2) + ' = <b>' + sg(dp, 2) + ' hPa</b></li>' +
        '<li>' + (tend === 0 ? '沒超過 ±1.6 hPa → <b>平穩</b>' : tend > 0 ? '超過 +1.6 hPa → <b>上升</b>' : '低於 −1.6 hPa → <b>下降</b>') + '</li>' +
        '<li>Z = ' + fm[0] + ' − ' + fm[1] + ' × ' + f(now, 1) + ' = ' + f(+fm[0] - +fm[1] * now, 1) + ' → 取整數 <b>' + Z.z + '</b></li>' +
        '<li>查表 → <b>' + Z.L + '：' + Z.txt + '</b></li></ol>');
      h.push('<p>MSP430 也用同一張表，只是它的趨勢是「現在 − 3 小時前」（看過去）；ESP32 用的是「3 小時後 − 現在」（看未來）。兩個字母一樣，代表氣壓一直往同一個方向走。</p>');
    }
    txt.innerHTML = h.join('');
  }
  return { set(mm) { m = mm; draw(); }, draw, go(s) { step = s; draw(); } };
}

// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 画面（index.html?board=unoled）で、外付けの LED 4 個に波が流れることを確かめる式。約 15 秒:
//   node tools/run_bench.mjs --file=tools/check_uno_led.js "--page=index.html?board=unoled" --wait=2500
// 見るもの: 4 個とも暗い所から明るい所まで変わる、1 周が 1.28 秒ほど、D11 → D10 → D9 → D6 の順に 1/4 周ずつ遅れる（回路内の時刻で測る）、実時間で進む
(async () => {
    const D = window.CircuitSimDebug, sleep = (ms) => new Promise(r => setTimeout(r, ms)), res = { ok: true, notes: [] }, bad = (m) => { res.ok = false; res.notes.push(m); };
    const until = async (f, ms) => { const t = performance.now(); while (!f() && performance.now() - t < ms) await sleep(100); return f(); };
    if (!await until(() => D.engine()?.tune?.on, 40000)) { bad('エンジンができない: ' + document.getElementById('load-error').textContent); return res; }
    await sleep(500);
    const refs = ['LW1', 'LW2', 'LW3', 'LW4'], T = [], L = [], t0 = performance.now(), s0 = D.simNs(); let last = -1;
    while (performance.now() - t0 < 6500) { const s = D.simNs(); if (s !== last) { const l = D.leds(); T.push(s / 1e9); L.push(refs.map(r => l[r])); last = s; } await sleep(8); }
    res.realtime = +((D.simNs() - s0) / 1e6 / (performance.now() - t0)).toFixed(3); res.samples = T.length;
    res.range = refs.map((_, k) => [Math.min(...L.map(l => l[k])), Math.max(...L.map(l => l[k]))]);
    // 周期 P の成分の大きさと位相（細かく P を振って、いちばん大きい所）
    const fit = (k, P) => { let c = 0, s = 0, m = L.reduce((a, l) => a + l[k], 0) / L.length; L.forEach((l, i) => { const w = 2 * Math.PI * T[i] / P; c += (l[k] - m) * Math.cos(w); s += (l[k] - m) * Math.sin(w); }); return [Math.hypot(c, s), Math.atan2(s, c) / (2 * Math.PI)]; };
    let best = [0, 0]; for (let P = 0.8; P < 2; P += 0.005) { const a = fit(0, P)[0]; if (a > best[0]) best = [a, P]; }
    res.periodS = +best[1].toFixed(3);
    const ph = refs.map((_, k) => fit(k, best[1])[1]); res.lag = ph.map(p => +(((p - ph[0]) % 1 + 1) % 1).toFixed(3));
    res.outputs = document.getElementById('outputs').innerText.replace(/\n/g, ' '); res.error = document.getElementById('load-error').textContent; res.engine = document.getElementById('engine').textContent;
    if (Math.abs(res.realtime - 1) > 0.05) bad('実時間で進んでいない');
    if (res.range.some(([a, b]) => a > 0.15 || b < 1.8)) bad('明るさの幅が足りない');
    if (Math.abs(res.periodS - 1.28) > 0.05) bad('周期が違う');
    if (res.lag.some((p, k) => Math.abs(p - k / 4) > 0.03 && k) ) bad('順番か間隔が違う');
    if (D.faults.length) bad('障害が出た');
    return res;
})()

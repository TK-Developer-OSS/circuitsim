// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 簡易オシロスコープ（画面の下の真ん中に出す板）。
// エンジン（精密版の集中定数、SimEngine.create）に probes = 接点の番号の並びを渡すと、バッチごとに全刻みの電圧が返る（out.probe）。
// それを接点ごとの輪（RING 刻みぶん）にためて、2 つのチャンネルを描く。
//   const scope = Scope.create({ nets: [{ name, probe }], fixed: { 名前: 電圧 }, defaults: { ch: [...], vdiv: [...], tdiv, ac: [...] } });
//   scope.reset(dtNs)            エンジンを作り直したとき（刻みが変わると、ためた波形は捨てる）
//   scope.attach(名前, ch, range) チャンネルを接点につなぐ。range = { min, v（上限）, hz } があれば、縦と横の目盛りも合わせる
//   scope.push(out.probe, n)     バッチの結果（probe の並びは nets の probe の順）
// 描くのは requestAnimationFrame（新しいデータが来たときだけ）。トリガーは CH1 の立ち上がり（レベルは長い窓の平均、または 0 V。ヒステリシスつき、刻みの間を補う）。
(function scopeFactory(global) {
    'use strict';
    const RING = 131072;
    const TDIV = [10, 20, 50, 100, 200, 500, 1e3, 2e3, 5e3, 1e4, 2e4, 5e4, 1e5, 2e5, 5e5, 1e6, 2e6, 5e6, 1e7];          // [ns]
    const VDIV = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5];                                  // [V]
    const COLOR = ['#fbbf24', '#38bdf8'];                                                     // CH1 = 黄、CH2 = 水色（実物のオシロの慣習）
    const NX = 10, NY = 8;
    const fmtT = (ns) => ns >= 1e6 ? `${+(ns / 1e6).toPrecision(3)} ms` : ns >= 1e3 ? `${+(ns / 1e3).toPrecision(3)} µs` : `${+ns.toPrecision(3)} ns`;
    const fmtV = (v) => Math.abs(v) >= 1 ? `${+v.toFixed(2)} V` : `${+(v * 1000).toFixed(Math.abs(v) >= 0.1 ? 0 : 1)} mV`;
    const fmtF = (hz) => hz >= 999.5e3 ? `${+(hz / 1e6).toPrecision(3)} MHz` : hz >= 1e3 ? `${+(hz / 1e3).toPrecision(3)} kHz` : `${+hz.toPrecision(3)} Hz`;

    function create({ nets, fixed = {}, defaults = {}, closable = false }) {
        const ring = nets.map(() => new Float32Array(RING));
        let w = 0, dt = 1, dirty = true, last = null;
        const st = {
            ch: (defaults.ch ?? [nets[0]?.name, nets[1]?.name]).slice(0, 2),
            vdiv: (defaults.vdiv ?? [1, 1]).slice(0, 2),
            ac: (defaults.ac ?? [true, true]).slice(0, 2),
            tdiv: defaults.tdiv ?? 1e6,
            run: true,
        };
        const el = document.createElement('div');
        el.className = 'absolute bottom-4 left-1/2 -translate-x-1/2 select-none rounded-2xl bg-slate-900/90 p-3 shadow-xl shadow-slate-900/20 ring-1 ring-slate-900/10';
        const sel = (k, opts, cur) => `<select data-k='${k}' class='rounded bg-slate-800 px-1 py-0.5 text-[11px] text-slate-200 ring-1 ring-slate-700'>`
            + opts.map(([v, t]) => `<option value='${v}'${String(v) === String(cur) ? ' selected' : ''}>${t}</option>`).join('') + '</select>';
        const netOpts = [...nets.map(n => [n.name, n.name]), ...Object.keys(fixed).map(k => [k, k])];
        const chRow = (i) => `<span class='flex items-center gap-1'><span class='font-semibold' style='color:${COLOR[i]}'>CH${i + 1}</span>`
            + sel(`ch${i}`, [['', '（なし）'], ...netOpts], st.ch[i] ?? '') + sel(`v${i}`, VDIV.map(v => [v, `${fmtV(v)}/div`]), st.vdiv[i])
            + sel(`a${i}`, [['1', 'AC（平均を中心）'], ['0', 'DC（0 V が中心）']], st.ac[i] ? '1' : '0') + '</span>';
        el.innerHTML = `<div class='mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-300'>`
            + `<span class='text-sm font-semibold text-slate-200'>オシロスコープ</span>${chRow(0)}${chRow(1)}`
            + `<span class='flex items-center gap-1'>${sel('t', TDIV.map(t => [t, `${fmtT(t)}/div`]), st.tdiv)}`
            + `<button data-k='run' class='rounded bg-slate-700 px-2 py-0.5 text-[11px] text-slate-100 hover:bg-slate-600'>停止</button>${closable ? `<button data-k='close' title='オシロを外す' class='rounded bg-slate-700 px-2 py-0.5 text-[11px] text-slate-100 hover:bg-slate-600'>✕</button>` : ''}</span></div>`
            + `<canvas data-k='cv' class='block rounded-lg bg-slate-950'></canvas>`
            + `<div data-k='meas' class='mt-1 flex justify-between font-mono text-[10px] text-slate-400'></div>`;
        el.style.width = '664px';                             // 波形の幅 640 + 余白。長いネットの名前で板だけ横に広がらないように
        document.body.appendChild(el);
        const cv = el.querySelector('[data-k=cv]'), meas = el.querySelector('[data-k=meas]');
        const W = 640, H = 256, dpr = global.devicePixelRatio || 1;
        cv.width = W * dpr; cv.height = H * dpr; cv.style.width = `${W}px`; cv.style.height = `${H}px`;
        const g = cv.getContext('2d');
        g.scale(dpr, dpr);
        el.addEventListener('change', (e) => {
            const k = e.target.dataset.k, v = e.target.value;
            if (k === 't') st.tdiv = +v;
            else if (k?.[0] === 'c') st.ch[+k[2]] = v;
            else if (k?.[0] === 'v') st.vdiv[+k[1]] = +v;
            else if (k?.[0] === 'a') st.ac[+k[1]] = v === '1';
            dirty = true;
        });
        el.querySelector('[data-k=run]').onclick = (e) => { st.run = !st.run; e.target.textContent = st.run ? '停止' : '再開'; dirty = true; };
        if (closable) el.querySelector('[data-k=close]').onclick = () => { el.style.display = 'none'; w = 0; };
        for (const s of el.querySelectorAll('select')) s.addEventListener('keydown', (e) => e.stopPropagation());     // 画面のキー操作（スイッチ）に取られないように

        const index = new Map(nets.map((n, i) => [n.name, i]));
        // チャンネルの値を読む関数: 刻みの通し番号 t（w より小さく、w − RING 以上）→ 電圧
        const reader = (name) => {
            if (name in fixed) return () => fixed[name];
            const i = index.get(name);
            if (i === undefined) return null;
            const r = ring[i];
            return (t) => r[t & (RING - 1)];
        };
        function draw() {
            dirty = false;
            g.clearRect(0, 0, W, H);
            g.strokeStyle = '#334155'; g.lineWidth = 1;
            for (let i = 0; i <= NX; i++) { g.beginPath(); g.moveTo(i * W / NX + 0.5, 0); g.lineTo(i * W / NX + 0.5, H); g.stroke(); }
            for (let j = 0; j <= NY; j++) { g.beginPath(); g.moveTo(0, j * H / NY + 0.5); g.lineTo(W, j * H / NY + 0.5); g.stroke(); }
            g.strokeStyle = '#64748b';
            g.beginPath(); g.moveTo(W / 2 + 0.5, 0); g.lineTo(W / 2 + 0.5, H); g.moveTo(0, H / 2 + 0.5); g.lineTo(W, H / 2 + 0.5); g.stroke();
            const span = Math.max(2, Math.min(RING >> 1, Math.round(st.tdiv * NX / dt)));      // 画面の横幅の刻み数
            const have = Math.min(w, RING);
            const text = [];
            if (have < 2) { meas.textContent = 'データを待っています'; return; }
            const n = Math.min(span, have);
            const rd = st.ch.map(reader);
            // AC の中心とトリガーのレベルは、画面の幅ではなく長い窓（最大 65,536 刻み）の平均。
            // 画面の幅の平均は、周期の端数のぶん毎回変わり、波形が上下と左右に揺れた
            const LONG = Math.min(have, RING >> 1);
            const mean = (f, t0, len) => { let s = 0; for (let t = t0; t < t0 + len; t++) s += f(t); return s / len; };
            const longStat = (f) => { let s = 0, lo = Infinity, hi = -Infinity; for (let t = w - LONG; t < w; t++) { const v = f(t); s += v; if (v < lo) lo = v; if (v > hi) hi = v; } return { m: s / LONG, lo, hi }; };
            // 平均を、横切る点の間（周期のちょうど整数倍）でとり直す。端数の周期の分だけ、平均とトリガーのレベルがフレームごとに動いた
            const refine = (f, st0) => {
                const h = 0.05 * (st0.hi - st0.lo);
                let armed = false, first = -1, lastC = -1;
                for (let t = w - LONG + 1; t < w; t++) { const v = f(t); if (v < st0.m - h) armed = true; else if (armed && v >= st0.m) { if (first < 0) first = t; lastC = t; armed = false; } }
                if (lastC - first < 2) return st0;
                let sum = 0; for (let t = first; t < lastC; t++) sum += f(t);
                return { ...st0, m: sum / (lastC - first) };
            };
            const ls = rd.map(f => f ? refine(f, longStat(f)) : null);
            // トリガー: CH1 の立ち上がり。ヒステリシス（振れ幅の 5 %）つきで、刻みの間を直線で補って端数の時刻まで出す（刻みの粗い時間軸で 1 刻みぶん跳ねないように）
            let tc = w - n / 2;                                       // 画面の真ん中に来る時刻（端数あり）
            if (rd[0] && have > n) {
                const f = rd[0], h = 0.05 * (ls[0].hi - ls[0].lo);
                // DC で 0 V を横切らない信号（0〜5 V のロジックなど）は、平均の高さでトリガーする
                const lv = st.ac[0] || ls[0].lo > -2 * h || ls[0].hi < 2 * h ? ls[0].m : 0;
                let armed = false, found = -1;
                for (let t = w - have + 1; t <= w - Math.ceil(n / 2); t++) {
                    const v = f(t);
                    if (v < lv - h) armed = true;
                    else if (armed && v >= lv && f(t - 1) < lv) { found = t; armed = false; }
                }
                if (found > 0) { const v0 = f(found - 1), v1 = f(found); tc = found - 1 + (lv - v0) / (v1 - v0 || 1); }
                tc = Math.max(w - have + n / 2, Math.min(w - n / 2, tc));
            }
            const ts = tc - n / 2;                                     // 画面の左端の時刻
            last = { tc, ts, centers: [] };
            for (let c = 0; c < 2; c++) {
                const f = rd[c];
                if (!f) continue;
                const t0 = Math.ceil(ts), m = ls[c].m, center = st.ac[c] ? m : 0, k = (H / NY) / st.vdiv[c];
                last.centers[c] = center;
                const y = (v) => H / 2 - (v - center) * k;
                const px = (t) => (t - ts) * W / n;
                g.strokeStyle = COLOR[c]; g.lineWidth = 1.5; g.beginPath();
                let lo = Infinity, hi = -Infinity;
                if (n <= W) {                                          // 1 刻みが 1 画素以上: 刻みの点を結ぶ
                    for (let t = t0 - 1; t <= ts + n + 1 && t < w; t++) {
                        const v = f(t);
                        if (t >= ts && t <= ts + n) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
                        if (t === t0 - 1) g.moveTo(px(t), y(v)); else g.lineTo(px(t), y(v));
                    }
                } else {                                               // 1 画素に何刻みも: 画素ごとの最小と最大
                    for (let x = 0; x < W; x++) {
                        const a = Math.floor(ts + x * n / W), b = Math.max(a + 1, Math.floor(ts + (x + 1) * n / W));
                        let mn = Infinity, mx = -Infinity;
                        for (let t = a; t < b && t < w; t++) { const v = f(t); if (v < mn) mn = v; if (v > mx) mx = v; }
                        if (mn === Infinity) break;
                        lo = Math.min(lo, mn); hi = Math.max(hi, mx);
                        if (x === 0) g.moveTo(x, y(mn));
                        g.lineTo(x, y(mn));
                        if (mx !== mn) g.lineTo(x, y(mx));
                    }
                }
                g.stroke();
                const mw = mean(f, t0, Math.max(1, Math.min(n, w - t0)));
                // 周波数: 平均を下から上へ横切る間隔
                let first = -1, lastX = -1, cnt = 0;
                for (let t = t0 + 1; t < t0 + n && t < w; t++) if (f(t - 1) < m && f(t) >= m) { if (first < 0) first = t; lastX = t; cnt++; }
                const hz = cnt >= 2 && hi - lo > 1e-3 ? (cnt - 1) / ((lastX - first) * dt * 1e-9) : 0;
                text.push(`<span style='color:${COLOR[c]}'>CH${c + 1} ${st.ch[c]}: ${fmtV(st.vdiv[c])}/div · ${st.ac[c] ? `Vpp ${fmtV(hi - lo)}` : `${(Math.round(lo * 10) / 10 + 0).toFixed(1)}V〜${hi.toFixed(1)}V`} · 平均 ${fmtV(mw)}${hz ? ` · ${fmtF(hz)}` : ''}</span>`);
            }
            text.push(`<span>${fmtT(st.tdiv)}/div${have < span ? `（データ ${fmtT(have * dt)} ぶん）` : ''}</span>`);
            meas.innerHTML = text.join('');
        }
        const loop = () => { if (dirty) draw(); requestAnimationFrame(loop); };
        requestAnimationFrame(loop);
        return {
            el,
            reset(dtNs) { dt = dtNs; w = 0; dirty = true; },
            attach(name, ch, range) {
                const put = (k, v) => { el.querySelector(`[data-k=${k}]`).value = String(v); };
                st.ch[ch] = name; put(`ch${ch}`, name);
                if (range) {
                    const swing = range.v - range.min, top = Math.max(Math.abs(range.v), Math.abs(range.min));
                    st.ac[ch] = swing < 0.3 * top;                // 高い所で小さく揺れる信号は、揺れだけを大きく見せる
                    st.vdiv[ch] = VDIV.find(v => (st.ac[ch] ? swing / 2 : top) <= 3.3 * v) ?? VDIV[VDIV.length - 1];
                    put(`a${ch}`, st.ac[ch] ? '1' : '0'); put(`v${ch}`, st.vdiv[ch]);
                    if (ch === 0) { st.tdiv = TDIV.find(t => t * NX >= 3e9 / range.hz) ?? TDIV[TDIV.length - 1]; put('t', st.tdiv); }
                }
                el.style.display = ''; dirty = true;
            },
            push(probe, n) {
                if (!st.run || !probe || el.style.display === 'none') return;
                for (let i = 0; i < ring.length; i++) {
                    const src = probe[i], r = ring[i];
                    for (let k = 0; k < n; k++) r[(w + k) & (RING - 1)] = src[k];
                }
                w += n; dirty = true;
            },
            state: st,
            get last() { return last; },      // 確かめ用: 最後に描いたときのトリガーの時刻と中心
        };
    }
    global.Scope = { create, RING };
})(window);

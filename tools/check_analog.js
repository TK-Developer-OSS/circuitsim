// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// アナログの素子（コンデンサ、電圧源、オペアンプ、ダイオード、可変抵抗）を、手で計算できる答えと照らし合わせる。
//   node tools/run_bench.mjs --file=tools/check_analog.js        （1 分以内）
// 回路は基板のファイルを使わず、部品の並び（フットプリントとネット）をここで直接書く。集中定数の版（SimEngine.create）と、
// DK 法の版（SimEngine.createDK、sim/dk.js）の両方で流す（DK 法の結果は名前の頭に [DK]）。
// 見るもの:
//   A. RC の低域通過（10 kΩ、15.9 nF、1 kHz）: 振幅 0.707 倍、位相 −45°
//   B. 4558 の非反転増幅（利得 11、9 V の片電源、基準 4.5 V）: 出力の振幅 1.1 V、中心 4.5 V
//   C. 利得 1001 で振り切れる: 出力は電源から 1.5 V 内側（1.5〜7.5 V）で止まる
//   D. 帰還にダイオード 2 本（逆向きに並べる）: 出力は 4.5 V ± 約 0.5 V に収まる
//   E. スルーレート: LM358（0.3 V/µs）と TL072（13 V/µs）を振り切らせ、出力の傾きの最大を測る
//   F. 可変抵抗: 10 kΩ（B カーブ）の真ん中と 1/4 で分圧が 0.5、0.25 になる
(async () => {
    const { device } = await SimEngine.initDevice();
    const out = { ok: true, cases: [] };
    device.onuncapturederror = (e) => { out.gpuError ??= e.error.message.slice(0, 600); out.ok = false; };
    const G = '/GND';
    // 部品の書き方: [ref, 値, ライブラリ, { 足: ネット }]、src = 外から当てる道具
    const fp = (ref, value, lib, pads, extra = {}) => ({ ref, value, lib, pads: Object.entries(pads).map(([num, net]) => ({ num, net, func: '' })), ...extra });
    const R = (ref, v, a, b) => fp(ref, v, 'Resistor_THT:R_Axial_DIN0207', { 1: a, 2: b });
    const C = (ref, v, a, b) => fp(ref, v, 'Capacitor_THT:C_Disc', { 1: a, 2: b });
    const D = (ref, v, k, a) => fp(ref, v, 'Diode_THT:D_DO-35', { 1: k, 2: a });
    const VS = (ref, plus, minus, src) => fp(ref, 'SRC', 'CircuitSim:Source', { '+': plus, '-': minus }, { src });
    const OP = (ref, v, p) => fp(ref, v, 'Package_DIP:DIP-8_W7.62mm', { 8: p.vp, 4: p.vn, 3: p.inP, 2: p.inN, 1: p.out });
    const POT = (ref, v, a, w, b) => fp(ref, v, 'Potentiometer_THT:Potentiometer_Alps_RK09K', { 1: a, 2: w, 3: b });
    // 流す: dt [ns]、刻み数。見るネットの電圧を毎刻み返す
    async function run(parts, nets, dtNs, ticks, opt = {}, maxStep = 0.5) {
        const circuit = PacketSim.buildCircuit({ footprints: parts, tracks: [] }, { ...PacketSim.DEFAULTS, ...opt });
        const f = SimEngine.flatten(circuit);
        const probes = nets.map(n => circuit.nodeIndex[n]);
        const e = ENG === 'dk' ? await SimEngine.createDK(device, f, { dt: dtNs, batchCap: 1024, maxStep, maxIt: 100, probes })
            : await SimEngine.create(device, f, { dt: dtNs, batchCap: 1024, maxStep, maxIt: 100, K: 32, fused: 'auto', probes });
        const wave = nets.map(() => new Float32Array(ticks));
        const t0 = performance.now();
        for (let done = 0; done < ticks;) {
            const n = Math.min(1024, ticks - done);      // 1 回のディスパッチを短く（重い回路で数秒かかると GPU が止められる）
            const r = await e.runBatch(n);
            r.probe.forEach((p, i) => wave[i].set(p.subarray(0, n), done));
            done += n;
        }
        const usPerTick = (performance.now() - t0) * 1000 / ticks;
        e.destroy();
        return { wave, usPerTick, N: f.N, EP: f.EP };
    }
    // 最後の span 刻みの、最大・最小・平均、基準の正弦波に対する振幅と位相（周波数 fHz）
    const stat = (w, span) => { const s = w.subarray(w.length - span); let mx = -1e9, mn = 1e9, sum = 0; for (const x of s) { mx = Math.max(mx, x); mn = Math.min(mn, x); sum += x; } return { max: mx, min: mn, mean: sum / s.length }; };
    const fit = (w, span, fHz, dtNs) => {
        let c = 0, s = 0, m = 0; const n0 = w.length - span;
        for (let k = n0; k < w.length; k++) m += w[k];
        m /= span;
        for (let k = n0; k < w.length; k++) { const ph = 2 * Math.PI * fHz * k * dtNs * 1e-9; c += (w[k] - m) * Math.cos(ph); s += (w[k] - m) * Math.sin(ph); }
        return { amp: 2 * Math.hypot(c, s) / span, phaseDeg: Math.atan2(c, s) * 180 / Math.PI };
    };
    let ENG = 'create';
    const check = (name, ok, detail) => { out.cases.push({ name: (ENG === 'dk' ? '[DK] ' : '') + name, ok, ...detail }); if (!ok) out.ok = false; };
    const r3 = (x) => +x.toFixed(3);

    for (const eng of ['create', 'dk']) {
    ENG = eng;
        // ---- A. RC の低域通過
        {
            const dt = 1000, ticks = 10000;      // 1 µs × 10 ms
            const parts = [VS('VS1', 'IN', G, { amp: 1, freq: 1000, r: 0.001 }), R('R1', '10k', 'IN', 'OUT'), C('C1', '15.915n', 'OUT', G)];
            const { wave, usPerTick } = await run(parts, ['IN', 'OUT'], dt, ticks);
            const a = fit(wave[0], 5000, 1000, dt), b = fit(wave[1], 5000, 1000, dt);
            const gain = b.amp / a.amp, ph = b.phaseDeg - a.phaseDeg;
            check('A RC 低域通過', Math.abs(gain - 0.7071) < 0.01 && Math.abs(ph + 45) < 1.5, { gain: r3(gain), phaseDeg: +ph.toFixed(1), usPerTick: r3(usPerTick) });
        }
        // 9 V の片電源と 4.5 V の基準（どちらも理想に近い電圧源。電源には 100 µF）
        const supply = [VS('VS9', 'V9', G, { dc: 9, r: 0.001 }), C('C9', '100u', 'V9', G), VS('VSR', 'VREF', G, { dc: 4.5, r: 0.001 })];
        const amp = (opamp, rf, rg, extra = [], inAmp = 0.1, freq = 1000) => [...supply,
            VS('VSIN', 'INP', G, { dc: 4.5, amp: inAmp, freq, r: 0.001 }),
            OP('U1', opamp, { vp: 'V9', vn: G, inP: 'INP', inN: 'INN', out: 'OUT' }),
            R('RF', rf, 'OUT', 'INN'), R('RG', rg, 'INN', 'VREF'), ...extra];
        // ---- B. 非反転増幅（利得 11）
        {
            const dt = 1000, ticks = 8000;
            const { wave, usPerTick, N, EP } = await run(amp('NJM4558D', '100k', '10k'), ['INP', 'OUT'], dt, ticks);
            const o = fit(wave[1], 4000, 1000, dt), s = stat(wave[1], 4000);
            check('B 4558 非反転 ×11', Math.abs(o.amp - 1.1) < 0.03 && Math.abs(s.mean - 4.5) < 0.05, { amp: r3(o.amp), mean: r3(s.mean), usPerTick: r3(usPerTick), nodes: N, parts: EP });
        }
        // ---- C. 振り切れ
        {
            const dt = 1000, ticks = 8000;
            const { wave } = await run(amp('RC4558P', '1M', '1k'), ['OUT'], dt, ticks);
            const s = stat(wave[0], 4000);
            check('C 4558 振り切れ', Math.abs(s.max - 7.5) < 0.15 && Math.abs(s.min - 1.5) < 0.15, { max: r3(s.max), min: r3(s.min) });
        }
        // ---- D. 帰還のダイオードで切る（逆向きに 2 本）
        {
            const dt = 1000, ticks = 8000;
            const { wave } = await run(amp('NJM4558D', '1M', '1k', [D('D1', '1N4148', 'OUT', 'INN'), D('D2', '1S1588', 'INN', 'OUT')]), ['OUT'], dt, ticks);
            const s = stat(wave[0], 4000);
            const up = s.max - 4.5, dn = 4.5 - s.min;
            check('D ダイオードで切る', up > 0.35 && up < 0.7 && dn > 0.35 && dn < 0.7 && Math.abs(up - dn) < 0.05, { max: r3(s.max), min: r3(s.min) });
        }
        // ---- E. スルーレート（ボルテージフォロワに 2 V の正弦波を入れ、追いつけない速さにする。出力の傾きの最大 = スルーレート）
        for (const [name, sr, freq, dt] of [['LM358N', 0.3, 70e3, 50], ['TL072CP', 13, 3e6, 2]]) {
            const ticks = Math.round(3 / freq / (dt * 1e-9));        // 3 周期
            const parts = [...supply.filter(x => x.ref !== 'C9'), VS('VSIN', 'INP', G, { dc: 4.5, amp: 2, freq, r: 0.001 }), OP('U1', name, { vp: 'V9', vn: G, inP: 'INP', inN: 'OUT', out: 'OUT' })];
            const { wave } = await run(parts, ['OUT'], dt, ticks, {}, 0.5);
            const w = wave[0];
            let best = 0;
            const k = Math.max(1, Math.round(0.02 / freq / (dt * 1e-9)));     // 周期の 2 % の差で傾きを見る
            for (let i = Math.floor(ticks / 3); i + k < ticks; i++) { const sl = Math.abs(w[i + k] - w[i]) / (k * dt * 1e-3); if (w[i] > 3 && w[i] < 6) best = Math.max(best, sl); }
            check(`E スルーレート ${name}`, Math.abs(best - sr) / sr < 0.15, { vPerUs: r3(best), want: sr });
        }
        // ---- F. 可変抵抗
        for (const pos of [0.5, 0.25]) {
            const parts = [VS('VS1', 'A', G, { dc: 1, r: 0.001 }), POT('VR1', 'B10k', 'A', 'W', G)];
            const { wave } = await run(parts, ['W'], 1000, 200, { pots: { VR1: pos } });
            const v = wave[0][199];
            check(`F 可変抵抗 ${pos}`, Math.abs(v - (1 - pos)) < 0.01, { v: r3(v), want: 1 - pos });
        }
    }
    return out;
})()

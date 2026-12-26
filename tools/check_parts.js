// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 工作でよく使う定番の部品と回路を、手で計算できる答えと照らし合わせる（sim/dk.js。印のあるものは集中定数の版でも）。
//   node tools/run_bench.mjs --file=tools/check_parts.js        （約 1 分）
//   分けて同時に流すとき: "--page=bench.html?only=状態のある" と "--page=bench.html?only=!状態のある"
// 見るもの: トランジスタの増幅と飽和（NPN / PNP / ダーリントン / 抵抗入り）、2 石の点滅、555、555 + 4017 の流れる LED、74HC14 と 4060 の RC 発振、MOSFET（N / P）、JFET、
//   74 と 4000 の状態のある IC（シフトレジスター、カウンター、ラッチ）、ツェナー、レギュレーター（足りない入力も）、リレー、コンパレーター + CdS、フォトカプラ、ULN2003、4066、4511 と 7 セグ、スイッチ（切り替え式も）
(async () => {
    const { device } = await SimEngine.initDevice();
    const out = { ok: true, cases: [] };
    device.onuncapturederror = (e) => { out.gpuError ??= e.error.message.slice(0, 600); out.ok = false; };
    const G = '/GND', V = 'VCC';
    const fp = (ref, value, lib, pads, func = {}) => ({ ref, value, lib, pads: Object.entries(pads).map(([num, net]) => ({ num, net, func: func[num] ?? '' })) });
    const R = (ref, v, a, b) => fp(ref, v, 'R:R_Axial_DIN0207', { 1: a, 2: b });
    const C = (ref, v, a, b) => fp(ref, v, 'C:CP_Radial_D5.0mm', { 1: a, 2: b });
    const D = (ref, v, k, a) => fp(ref, v, 'D:D_DO-35', { 1: k, 2: a });
    const LED = (ref, a, k, v = 'RED') => fp(ref, v, 'LED_THT:LED_D5.0mm', { 1: k, 2: a }, { 1: 'K', 2: 'A' });
    const Q = (ref, v, b, c, e) => fp(ref, v, 'Package_TO_SOT_THT:TO-92_Inline', { 1: b, 2: c, 3: e }, { 1: 'B', 2: 'C', 3: 'E' });
    const M = (ref, v, g, d, s) => fp(ref, v, 'Package_TO_SOT_THT:TO-220-3', { 1: g, 2: d, 3: s }, { 1: 'G', 2: 'D', 3: 'S' });
    const IC = (ref, v, pads) => fp(ref, v, 'Package_DIP:DIP-16_W7.62mm', pads);
    const VS = (v, net = V, ref = 'BT1', r = 1e-4) => ({ ref, value: 'SRC', lib: 'CircuitSim:Source', pads: [{ num: '+', net, func: '' }, { num: '-', net: G, func: '' }], src: { dc: v, r } });
    const SW = (ref, pads, lib = 'SW:SW_PUSH_6mm') => fp(ref, ref, lib, pads);
    const parts2 = (list) => PacketSim.buildCircuit({ footprints: list, tracks: [] }, { ...PacketSim.DEFAULTS, supply: list.find(f => f.src)?.src.dc });
    // 流す: sec 秒、刻み dt [ns]。held(t) = 押しているスイッチの名前の配列
    async function run(list, nets, dt, sec, opt = {}) {
        const circuit = parts2(list), f = SimEngine.flatten(circuit), ticks = Math.round(sec * 1e9 / dt), CH = 2048;
        const probes = nets.map((n) => { const k = circuit.nodeIndex[n]; if (k === undefined) throw new Error('接点が無い: ' + n); return k; });
        const o = { dt, batchCap: CH, maxStep: 0.5, maxIt: 100, probes, K: 48, fused: 'auto' };
        const e = opt.engine === 'create' ? await SimEngine.create(device, f, o) : await SimEngine.createDK(device, f, o);
        const wave = nets.map(() => new Float32Array(ticks));
        let iters = 0, acc = null;
        const t0 = performance.now();
        for (let done = 0; done < ticks;) {
            const n = Math.min(CH, ticks - done);
            if (opt.held) { const h = opt.held(done * dt * 1e-9); e.setAllInputs((i) => h.includes(circuit.switches[i])); }
            const r = await e.runBatch(n);
            r.probe.forEach((p, i) => wave[i].set(p.subarray(0, n), done));
            iters = Math.max(iters, r.iters[0]); acc = r.partAcc; acc.span = n * dt;
            done += n;
        }
        const us = (performance.now() - t0) * 1000 / ticks;
        e.destroy();
        const last = Object.fromEntries(nets.map((n, i) => [n, wave[i][ticks - 1]]));
        // 部品の電流 [mA]（最後のバッチの平均）
        const cur = (ref, pick = () => true) => { const k = circuit.elements.findIndex((x) => x.ref === ref && pick(x)); return acc[f.partIndex.indexOf(k)] / acc.span; };
        return { wave, last, us, iters, N: e.N, NE: e.NE, cur, dt, ticks };
    }
    const r3 = (x) => (typeof x === 'number' ? +x.toFixed(3) : x);
    const near = (x, want, tol) => Math.abs(x - want) <= tol;
    const check = (name, ok, info, r) => { out.cases.push({ name, ok, ...Object.fromEntries(Object.entries(info).map(([k, v]) => [k, r3(v)])), ...(r ? { us: r3(r.us), N: r.N, it: r.iters } : {}) }); if (!ok) out.ok = false; };
    // 立ち上がりの周期（後ろの半分の平均）[s]
    const period = (w, dt, mid) => { const up = []; for (let k = 1; k < w.length; k++) if (w[k - 1] <= mid && w[k] > mid) up.push(k); return up.length < 3 ? 0 : (up.at(-1) - up[1]) / (up.length - 2) * dt * 1e-9; };
    const only = new URLSearchParams(location.search).get('only');       // 名前の一部。頭に ! を付けると、それ以外
    const T = async (name, fn) => { if (only && (only[0] === '!' ? name.includes(only.slice(1)) : !name.includes(only))) return; try { await fn(name); } catch (e) { check(name, false, { error: String(e.message ?? e).slice(0, 300) }); } };

    for (const engine of ['dk', 'create']) {
        const tag = engine === 'dk' ? '' : '［集中定数］', o = { engine };
        await T(tag + 'NPN の増幅', async (n) => {        // Ib = (5 − 0.65) ÷ 100 k = 43 µA、hFE 180 → 7.8 mA、100 Ω で 0.78 V
            const r = await run([VS(5), R('RB', '100k', V, 'B'), R('RC', '100', V, 'C'), Q('Q1', '2SC1815-Y', 'B', 'C', G)], ['B', 'C'], 1e4, 0.02, o);
            check(n, near(r.last.B, 0.7, 0.06) && near(r.last.C, 4.22, 0.06), r.last, r);
        });
        await T(tag + 'NPN の飽和', async (n) => {
            const r = await run([VS(5), R('RB', '4.7k', V, 'B'), R('RC', '1k', V, 'C'), Q('Q1', '2N3904', 'B', 'C', G)], ['C'], 1e4, 0.02, o);
            check(n, r.last.C > 0.005 && r.last.C < 0.2, r.last, r);
        });
        await T(tag + 'PNP のスイッチ', async (n) => {
            const r = await run([VS(5), R('RB', '4.7k', 'B', G), R('RC', '1k', 'C', G), Q('Q1', '2SA1015', 'B', 'C', V)], ['B', 'C'], 1e4, 0.02, o);
            check(n, near(r.last.B, 4.3, 0.1) && r.last.C > 4.8, r.last, r);
        });
        await T(tag + '4000 と 74 の状態機械', async (n) => {      // 4013 を 2 分周、74HC390 の 2 分周と 5 分周（クロックは 74HC14 の RC 発振）
            const hc = IC('U1', '74HC14', { 1: 'X', 2: 'CK', 14: '/VDD', 7: G });
            const r = await run([hc, R('R1', '10k', 'CK', 'X'), C('C1', '1n', 'X', G), IC('U2', 'CD4013BE', { 14: '/VDD', 7: G, 3: 'CK', 5: 'NQ', 2: 'NQ', 1: 'Q', 4: G, 6: G, 11: G, 9: G, 8: G, 10: G }),
                IC('U3', '74HC390', { 16: '/VDD', 8: G, 1: 'CK', 2: G, 3: 'A', 4: 'A', 7: 'D10', 15: G, 14: G, 12: G })], ['CK', 'Q', 'D10'], engine === 'dk' ? 100 : 50, engine === 'dk' ? 1e-3 : 2e-4, o);
            const p = r.wave.map((w) => period(w, r.dt, 2.5));
            check(n, near(p[1] / p[0], 2, 0.06) && (engine !== 'dk' || near(p[2] / p[0], 10, 0.3)) && near(p[0], 7.4e-6, 0.8e-6), { ck: p[0] * 1e6, q: p[1] / p[0], d10: p[2] / p[0] }, r);
        });
        await T(tag + 'P チャネルと N チャネル', async (n) => {
            const r = await run([VS(5), M('Q1', 'IRLZ44N', V, 'L', G), R('R1', '100', V, 'L'), M('Q2', 'AO3401', G, 'H', V), R('R2', '100', 'H', G), M('Q3', 'IRF540', G, 'O', G), R('R3', '1k', V, 'O')], ['L', 'H', 'O'], 1e4, 0.02, o);
            check(n, r.last.L < 0.01 && r.last.H > 4.98 && r.last.O > 4.99, r.last, r);
        });
    }
    await T('ダーリントンと抵抗入り', async (n) => {
        const r = await run([VS(5), R('RB', '10k', V, 'B1'), R('RC', '100', V, 'C1'), Q('Q1', 'TIP122', 'B1', 'C1', G), R('RL', '1k', V, 'C2'), Q('Q2', 'DTC114E', V, 'C2', G), R('R3', '1k', 'C3', G), Q('Q3', 'DTA114E', G, 'C3', V)], ['B1', 'C1', 'C2', 'C3'], 1e4, 0.02);
        check(n, near(r.last.B1, 1.35, 0.2) && near(r.last.C1, 0.7, 0.2) && r.last.C2 < 0.2 && r.last.C3 > 4.8, r.last, r);
    });
    await T('2 石の点滅（マルチバイブレーター）', async (n) => {   // 周期 = 2 × 47 k × 10 µ × ln((6 − 0.7 + 4.3) ÷ (6 − 0.7)) = 0.56 秒（LED の分だけ、振れ幅が電源より小さい）
        const r = await run([VS(6), R('R1', '1k', V, 'A1'), LED('D1', 'A1', 'C1'), R('R4', '1k', V, 'A2'), LED('D2', 'A2', 'C2'), R('R2', '47k', V, 'B1'), R('R3', '47k', V, 'B2'), C('C1', '10u', 'C1', 'B2'), C('C2', '10u', 'C2', 'B1'),
            Q('Q1', '2SC1815', 'B1', 'C1', G), Q('Q2', '2SC1815', 'B2', 'C2', G)], ['C1', 'C2', 'B1'], 5e4, 5);
        const p = period(r.wave[0], r.dt, 2), half = r.wave[0].subarray(r.ticks >> 1), opp = half.reduce((s, x, k) => s + ((x > 1.5) !== (r.wave[1][(r.ticks >> 1) + k] > 1.5) ? 1 : 0), 0) / half.length;
        check(n, near(p, 0.545, 0.04) && opp > 0.9 && Math.min(...r.wave[2]) > -6, { period: p, opposite: opp, minB: Math.min(...r.wave[2]) }, r);
    });
    for (const [part, hi] of [['NE555P', 7.6], ['LMC555CN', 8.6]]) await T('555 の点滅 ' + part, async (n) => {       // 周期 = 0.693 × (1 k + 2 × 10 k) × 10 µ = 0.1455 秒、High の割合 11 / 21
        const r = await run([VS(9), IC('U1', part, { 8: V, 1: G, 4: V, 2: 'T', 6: 'T', 7: 'DIS', 3: 'O', 5: 'CV' }), C('C2', '10n', 'CV', G), R('R1', '1k', V, 'DIS'), R('R2', '10k', 'DIS', 'T'), C('C1', '10u', 'T', G), R('R3', '1k', 'O', 'LA'), LED('D1', 'LA', G)], ['O', 'T', 'CV'], 3e4, 1.5);
        const p = period(r.wave[0], r.dt, 4), w = r.wave[0].subarray(r.ticks >> 1), duty = w.reduce((s, x) => s + (x > 4 ? 1 : 0), 0) / w.length;
        check(n, near(p, 0.1455, 0.007) && near(duty, 0.52, 0.04) && near(Math.max(...w), hi, 0.25) && near(r.last.CV, 6, 0.05), { period: p, duty, max: Math.max(...w), cv: r.last.CV }, r);
    });
    await T('555 + 4017 の流れる LED', async (n) => {
        const q = [3, 2, 4, 7, 10, 1, 5, 6, 9, 11], pads = { 16: V, 8: G, 14: 'O', 13: G, 15: G, 12: 'unconnected-(U2-CO)' };
        q.forEach((p, k) => { pads[p] = 'Q' + k; });
        const r = await run([VS(9), IC('U1', 'NE555', { 8: V, 1: G, 4: V, 2: 'T', 6: 'T', 7: 'DIS', 3: 'O' }), R('R1', '1k', V, 'DIS'), R('R2', '10k', 'DIS', 'T'), C('C1', '1u', 'T', G), IC('U2', 'CD4017BE', pads), ...q.map((_, k) => LED('D' + k, 'Q' + k, 'K')), R('R3', '470', 'K', G)],
            [...q.map((_, k) => 'Q' + k), 'O'], 2e4, 0.5);
        const seq = []; let bad = 0;
        for (let t = r.ticks >> 2; t < r.ticks; t += 5) { const on = q.map((_, k) => r.wave[k][t] > 2.2 ? k : -1).filter((k) => k >= 0); if (on.length > 1) bad++; if (on.length === 1 && seq.at(-1) !== on[0]) seq.push(on[0]); }
        const good = seq.slice(1).every((x, i) => x === (seq[i] + 1) % 10);
        check(n, good && seq.length > 15 && bad < 3, { steps: seq.length, first: seq.slice(0, 12).join(''), bad }, r);
    });
    await T('4060 の RC 発振と分周', async (n) => {          // f ≈ 1 ÷ (2.3 × 100 k × 1 n) = 4.3 kHz。Q4 は 16 分周
        const r = await run([VS(9), IC('U1', '4060', { 16: V, 8: G, 12: G, 11: 'IN', 10: 'N', 9: 'P', 7: 'Q4', 3: 'Q14' }), R('RT', '100k', 'N', 'M'), C('CT', '1n', 'P', 'M'), R('RS', '1M', 'M', 'IN')], ['P', 'Q4'], 2000, 0.03);
        const p = period(r.wave[0], r.dt, 4.5), p4 = period(r.wave[1], r.dt, 4.5);
        check(n, near(p, 2.3e-4, 0.3e-4) && near(p4 / p, 16, 0.3), { hz: 1 / p, div: p4 / p }, r);
    });
    await T('ツェナーとレギュレーター', async (n) => {
        const reg = (ref, v, i, g, o, order) => { const f = fp(ref, v, 'Package_TO_SOT_THT:TO-220-3_Vertical', { 1: order === 'adj' ? g : i, 2: order === 'adj' ? o : g, 3: order === 'adj' ? i : o }, order === 'adj' ? { 1: 'ADJ', 2: 'VO', 3: 'VI' } : { 1: 'VI', 2: 'GND', 3: 'VO' }); return { ...f, reg: PacketSim.regOf(f) }; };
        const r = await run([VS(12), VS(6, 'LOW', 'BT2'), R('R1', '1k', V, 'Z'), D('D1', '1N4733A', 'Z', G), D('D2', '1N4742', 'ZH', G), R('R9', '100', V, 'ZH'), R('RF', '1k', V, 'F'), D('D3', '1N4733A', G, 'F'),
            reg('U1', 'L7805', V, G, 'O5'), R('R2', '100', 'O5', G), reg('U2', '7805', 'LOW', G, 'OL'), R('R3', '100', 'OL', G), reg('U3', 'LM317', V, 'ADJ', 'OA', 'adj'), R('R4', '240', 'OA', 'ADJ'), R('R5', '720', 'ADJ', G), reg('U4', 'AMS1117-3.3', 'O5', G, 'O3'), R('R6', '100', 'O3', G)], ['Z', 'ZH', 'F', 'O5', 'OL', 'OA', 'O3'], 1e4, 0.02);
        check(n, near(r.last.Z, 5.1, 0.12) && r.last.ZH > 11.4 && near(r.last.F, 0.7, 0.1) && near(r.last.O5, 5, 0.05) && near(r.last.OL, 4.3, 0.1) && near(r.last.OA, 5, 0.1) && near(r.last.O3, 3.3, 0.05) && near(r.cur('BT1'), -(50 + 33 + 5.2 + 6.9 + 11.3), 12), { ...r.last, mA: r.cur('BT1') }, r);
    });
    await T('スイッチ、トランジスタ、リレー', async (n) => {
        const relay = fp('K1', 'SRD-05VDC-SL-C', 'Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C', { 1: V, 2: V, 3: 'NO', 4: 'NC', 5: 'C' });
        const r = await run([VS(5), SW('SW1', { 1: V, 2: 'S' }), R('R1', '1k', 'S', 'B'), R('R0', '10k', 'S', G), Q('Q1', '2SC2120', 'B', 'C', G), D('D1', '1N4001', V, 'C'), relay, R('RA', '1k', 'NO', G), R('RB', '1k', 'NC', G)], ['NO', 'NC', 'C'], 2e4, 0.4, { held: (t) => (t > 0.15 && t < 0.3 ? ['SW1'] : []) });
        const at = (s) => r.wave.map((w) => w[Math.round(s * 1e9 / r.dt)]), a = at(0.1), b = at(0.25), c = at(0.39);
        check(n, a[0] < 0.1 && a[1] > 4.9 && b[0] > 4.8 && b[1] < 0.1 && b[2] < 0.4 && c[0] < 0.1 && c[1] > 4.9, { off: a.map(r3).join('/'), on: b.map(r3).join('/'), back: c.map(r3).join('/') }, r);
    });
    await T('CdS とコンパレーター、切り替えスイッチ', async (n) => {
        const cds = fp('R1', 'GL5528', 'OptoDevice:R_LDR_5.1x4.3mm', { 1: V, 2: 'A' });
        const r = await run([VS(5), cds, R('R2', '10k', 'A', G), R('R3', '10k', V, 'REF'), R('R4', '10k', 'REF', G), IC('U1', 'LM393', { 8: V, 4: G, 3: 'A', 2: 'REF', 1: 'O', 5: G, 6: 'REF', 7: 'O2' }), R('R5', '10k', V, 'O'), R('R6', '10k', V, 'O2'),
            SW('SW1', { 1: V, 2: 'W', 3: G }, 'Button_Switch_THT:SW_Slide_SPDT_Straight'), R('R7', '10k', 'W', G)], ['A', 'O', 'O2', 'W'], 2e4, 0.1, { held: (t) => (t > 0.05 ? ['SW1'] : []) });
        const w0 = r.wave[3][1000];
        check(n, near(r.last.A, 5 * 10 / (10 + Math.sqrt(500)), 0.1) && r.last.O < 0.2 && r.last.O2 < 0.2 && w0 > 4.9 && r.last.W < 0.1, { ...r.last, w0 }, r);
    });
    await T('フォトカプラ、ULN2003、アナログスイッチ', async (n) => {
        const o = fp('U1', 'PC817', 'Package_DIP:DIP-4_W7.62mm', { 1: 'LA', 2: G, 3: G, 4: 'OC' });
        const r = await run([VS(5), R('R1', '1k', V, 'LA'), o, R('R2', '4.7k', V, 'OC'), R('R3', '100', V, 'OD'), fp('U4', 'TLP785', 'Package_DIP:DIP-4_W7.62mm', { 1: 'LB', 2: G, 3: G, 4: 'OD' }), R('R4', '1k', V, 'LB'),
            IC('U2', 'ULN2003A', { 1: V, 2: G, 8: G, 9: V, 16: 'U1O', 15: 'U2O' }), R('R5', '100', V, 'U1O'), R('R6', '100', V, 'U2O'), IC('U3', 'CD4066', { 14: V, 7: G, 13: V, 5: G, 1: V, 2: 'S1', 4: 'S2', 3: V }), R('R7', '10k', 'S1', G), R('R8', '10k', 'S2', G)], ['LA', 'OC', 'OD', 'U1O', 'U2O', 'S1', 'S2'], 1e4, 0.05);
        check(n, near(r.last.LA, 1.15, 0.15) && r.last.OC < 0.3 && near(r.last.OD, 5 - 0.385, 0.08) && near(r.last.U1O, 0.8, 0.1) && r.last.U2O > 4.9 && near(r.last.S1, 4.95, 0.03) && r.last.S2 < 0.05, r.last, r);
    });
    await T('4511 と 7 セグ', async (n) => {
        const seg = fp('DS1', 'HDSP-7503', 'Display_7Segment:HDSP-7503', { 1: 'COM', 2: 'SF', 3: 'SG', 4: 'SE', 5: 'SD', 6: 'COM', 8: 'SC', 9: 'SB', 10: 'SA' }, { 1: 'CC', 2: 'F', 3: 'G', 4: 'E', 5: 'D', 6: 'CC', 7: 'DP', 8: 'C', 9: 'B', 10: 'A' });
        const S = ['A', 'B', 'C', 'D', 'E', 'F', 'G'], o = [13, 12, 11, 10, 9, 15, 14], pads = { 16: V, 8: G, 7: V, 1: V, 2: G, 6: G, 3: V, 4: V, 5: G };
        o.forEach((p, k) => { pads[p] = 'O' + S[k]; });
        const r = await run([VS(5), IC('U1', 'CD4511BE', pads), ...S.map((s, k) => R('R' + k, '330', 'O' + s, 'S' + s)), seg, R('RC', '1', 'COM', G)], ['OA', 'OE'], 1e4, 0.05);
        const ma = S.map((s) => r.cur('DS1', (x) => x.led === 'DS1.' + s));        // 3 → a b c d g
        check(n, S.every((s, k) => ('ABCDG'.includes(s) ? ma[k] > 3 : ma[k] < 0.1)), { mA: ma.map(r3).join(' ') }, r);
    });
    await T('JFET と 2N7000', async (n) => {
        const r = await run([VS(9), fp('Q1', '2SK170', 'P:TO-92', { 1: 'D', 2: G, 3: 'S' }, { 1: 'D', 2: 'G', 3: 'S' }), R('R1', '100', V, 'D'), R('R2', '1', 'S', G), fp('Q2', '2N7000', 'P:TO-92', { 1: G, 2: V, 3: 'N' }), R('R3', '1k', V, 'N')], ['D', 'N'], 1e4, 0.02);
        check(n, near(r.last.D, 9 - 0.6, 0.1) && r.last.N < 0.05, r.last, r);
    });
    // ---- 規模: 同じ点滅回路を並べても、多段につないでも、同じ解き方で動く（手間は規模にほぼ比例。途中で急に遅くなったり、開けなくなったりしない）
    const blink = (j) => { const n = (x) => x + j; return [R('RA' + j, '1k', V, n('LA')), LED('DA' + j, n('LA'), n('CA')), R('RB' + j, '1k', V, n('LB')), LED('DB' + j, n('LB'), n('CB')), R('RC' + j, '47k', V, n('BA')), R('RD' + j, '47k', V, n('BB')),
        C('C1' + j, '10u', n('CA'), n('BB')), C('C2' + j, '10u', n('CB'), n('BA')), Q('Q1' + j, '2SC1815', n('BA'), n('CA'), G), Q('Q2' + j, '2SC1815', n('BB'), n('CB'), G)]; };
    for (const k of [1, 8, 32]) await T(`規模: 点滅回路 ${k} 組`, async (n) => {
        const r = await run([VS(9), ...Array.from({ length: k }, (_, j) => blink(j)).flat()], ['CA0', 'CB' + (k - 1)], 33000, 3);
        const p = r.wave.map((w) => period(w, r.dt, 3)), mx = Math.max(...r.wave.flatMap((w) => [Math.max(...w), -Math.min(...w)]));
        check(n, p.every((x) => near(x, 0.6, 0.06)) && mx < 9.1 && r.us < 12 + 1.5 * k, { period: p.map((x) => x.toFixed(3)).join('/'), max: mx, limit: 12 + 1.5 * k }, r);
    });
    await T('規模: 24 段のアンプ（電源を通じて発振する）', async (n) => {       // 正帰還で飛び移る所でも、電圧が電源の外へ出ない
        const L = [VS(9)]; for (let j = 0; j < 24; j++) L.push(R('RF' + j, '100', j ? 'P' + j : V, 'P' + (j + 1)), R('R1' + j, '47k', 'P' + (j + 1), 'B' + j), R('R2' + j, '10k', 'B' + j, G), R('RK' + j, '4.7k', 'P' + (j + 1), 'K' + j), R('RE' + j, '1k', 'E' + j, G),
            C('CE' + j, '10u', 'E' + j, G), C('CI' + j, '1u', j ? 'K' + (j - 1) : G, 'B' + j), Q('Q' + j, '2SC1815', 'B' + j, 'K' + j, 'E' + j));
        const r = await run(L, ['K0', 'K12', 'K23'], 33000, 0.4), mx = Math.max(...r.wave.map((w) => Math.max(...w))), mn = Math.min(...r.wave.map((w) => Math.min(...w)));
        check(n, mx < 9.1 && mn > -9.1 && r.last.K0 > 3, { ...r.last, mx, mn }, r);
    });
    // ---- 状態のある IC: 入力を 1 刻みずつ与えて、出力を読む。clk = 上げ下げする足
    await T('状態のある IC の中身', async (n) => {
        const all = [...new Set(Object.values(PacketSim.IC_MODELS).filter((m) => m.kind === PacketSim.IC_KIND.SEQ).map((m) => m.lut[0]))];
const mod = device.createShaderModule({ code: `var<private> icState: array<u32, 8>;\n${SimLogic.wgsl(all)}\n@compute @workgroup_size(1) fn main() { icState[0] = icSeq(1u, 0u, 0u, false).x; }` });
        const errs = (await mod.getCompilationInfo()).messages.filter((m) => m.type === 'error');
        check(`${n}: 式の組み立て（${all.length} 種類）`, !errs.length, { first: errs[0]?.message ?? '' });
        const chip = async (value, inputs, outputs, fixed, steps) => {
            const M = PacketSim.modelOf(value), pads = { [M.vcc]: V, [M.gnd]: G };
            for (const [p, v] of Object.entries(fixed)) pads[p] = v ? V : G;
            inputs.forEach((p) => { pads[p] = 'I' + p; }); outputs.forEach((p) => { pads[p] = 'O' + p; });
            const list = [VS(5), IC('U1', value, pads), ...inputs.map((p) => VS(0, 'I' + p, 'S' + p, 0.001)), ...outputs.map((p) => R('RL' + p, '100k', 'O' + p, G))];
            const c = parts2(list), f = SimEngine.flatten(c), e = await SimEngine.createDK(device, f, { dt: 1000, batchCap: 8, maxIt: 50, K: 8 });
            const k = Object.fromEntries(inputs.map((p) => [p, c.elements.findIndex((x) => x.ref === 'S' + p)])), read = [];
            const put = async (o) => { for (const [p, v] of Object.entries(o)) e.setPart(k[p], [0.001, v ? 5 : 0, 0, 0]); const r = await e.runBatch(4); return outputs.reduce((s, p, b) => s | (e.voltage(r, c.nodeIndex['O' + p]) > 2.5 ? 1 << b : 0), 0); };
            for (const st of steps) { let x = 0; for (const o of st) x = await put(o); read.push(x); }
            e.destroy();
            return read;
        };
        const rep = (n, x) => Array.from({ length: n }, () => x), pulse = (p, more = {}) => [{ ...more, [p]: 0 }, { [p]: 1 }], down = (p) => [{ [p]: 1 }, { [p]: 0 }];
        const CASES = [
            // [名前, 型番, 入力, 出力（下の桁から）, つなぎっぱなしの足, 手順, 答え]
            ['シフトレジスター 595', '74HC595', ['14', '11', '12'], ['15', '1', '2', '3', '4', '5', '6', '7'], { 10: 1, 13: 0 }, [[{ 14: 0, 11: 0, 12: 0 }, ...[1, 0, 1, 1, 0, 0, 1, 0].flatMap((b) => [{ 14: b, 11: 0 }, { 11: 1 }])], [{ 12: 1 }]], [null, 0b10110010]],
            ['8 ビット 164', '74HC164', ['1', '8'], ['3', '4', '5', '6', '10', '11', '12', '13'], { 2: 1, 9: 1 }, [[{ 1: 1, 8: 0 }], pulse('8', { 1: 1 }), pulse('8', { 1: 1 }), pulse('8', { 1: 0 })], [0, 1, 3, 6]],
            ['並列 → 直列 165', '74HC165', ['1', '2'], ['9'], { 15: 0, 10: 0, 11: 1, 12: 0, 13: 1, 14: 1, 3: 0, 4: 0, 5: 1, 6: 0 }, [[{ 1: 0, 2: 0 }, { 1: 1 }], ...rep(7, pulse('2'))], [0, 1, 0, 0, 1, 1, 0, 1]],
            ['上げ下げ 193', '74HC193', ['5', '4', '14'], ['3', '2', '6', '7'], { 11: 1, 15: 0, 1: 0, 10: 0, 9: 0 }, [[{ 5: 1, 4: 1, 14: 1 }, { 14: 0 }], ...rep(3, pulse('5')), ...rep(4, pulse('4'))], [0, 1, 2, 3, 2, 1, 0, 15]],
            ['4 ビット 161', '74HC161', ['2', '1'], ['14', '13', '12', '11', '15'], { 3: 0, 4: 0, 5: 0, 6: 0, 7: 1, 10: 1, 9: 1 }, [[{ 1: 0, 2: 0 }, { 1: 1 }], ...rep(16, pulse('2'))], [...Array(15).keys(), 31, 0]],
            ['10 進 LS90', '74LS90', ['14'], ['12', '9', '8', '11'], { 2: 0, 3: 0, 6: 0, 7: 0 }, [[{ 14: 0 }], ...rep(3, down('14'))], [0, 1, 0, 1]],
            ['JK 4027', '4027', ['3', '6', '5'], ['1', '2'], { 4: 0, 7: 0 }, [[{ 3: 0, 6: 1, 5: 0 }, { 3: 1 }], pulse('3', { 5: 1 }), pulse('3'), pulse('3', { 6: 0 })], [1, 2, 1, 2]],
            ['D ラッチ 74HC74', '74HC74', ['3', '2'], ['5', '6'], { 1: 1, 4: 1 }, [pulse('3', { 2: 1 }), [{ 2: 0 }], pulse('3')], [1, 1, 2]],
            ['12 段 4040', '4040', ['10', '11'], ['9', '7', '6', '5'], {}, [[{ 10: 0, 11: 1 }, { 11: 0 }], ...rep(5, down('10'))], [0, 1, 2, 3, 4, 5]],
            ['7 セグを直接 4026', '4026', ['1', '15'], ['10', '12', '13', '9', '11', '6', '7'], { 2: 0, 3: 1 }, [[{ 1: 0, 15: 1 }, { 15: 0 }], ...rep(3, pulse('1'))], [63, 6, 91, 79]],
            ['3 状態 244', '74HC244', ['2', '1'], ['18'], {}, [[{ 1: 0, 2: 1 }], [{ 2: 0 }], [{ 2: 1, 1: 1 }]], [1, 0, 0]],
            ['8 個のラッチ 573', '74HC573', ['2', '11'], ['19'], { 1: 0 }, [[{ 2: 1, 11: 1 }], [{ 11: 0 }, { 2: 0 }], [{ 11: 1 }]], [1, 1, 0]],
            ['7 セグ LS47', '74LS47', ['7', '1', '2', '6'], ['13', '12', '11', '10', '9', '15', '14'], { 3: 1, 4: 1, 5: 1 }, [[{ 7: 0, 1: 0, 2: 0, 6: 0 }], [{ 7: 1 }]], [0, 0]],      // 引き込むだけの出力なので、抵抗で GND へ引いた線は 0 のまま
        ];
        for (const [name, value, ins, outs, fixed, steps, want] of CASES) {
            let got; try { got = await chip(value, ins, outs, fixed, steps); } catch (err) { check(name, false, { error: String(err.message).slice(0, 200) }); continue; }
            check(name, want.every((w, i) => w === null || got[i] === w), { got: got.join(' '), want: want.join(' ') });
        }
    });
    return out;
})()

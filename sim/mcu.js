// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// マイコン（ATmega328P）1 個の基板の高速版。外のバスが無いので、手続き単位 = 命令 1 個。命令と周辺は sim/avr.js の WGSL をそのまま使う。
//   SimEngine.createAvr(device, f, { names, icNames, init }) → sim/proc.js の createProc と同じ形（画面からは同じように使える）
// GPU の 1 スレッドが命令を順に実行する。作業用とデータ空間（2368 語）は、始めにワークグループの共有メモリへ写し、終わりに書き戻す（VRAM を直接読むより速い）。
// 眠っている間（SLEEP）は、次に周辺の面倒を見る時刻まで飛ばす。
// 電圧は、足の状態（出す値、プルアップ、PWM の割合）から、回路全体の直流の解で出す（JavaScript、倍精度。同じ状態の解は覚えておく）。PWM の足は、High と Low の解を割合で混ぜた平均。
// 外から足に届く値（スイッチ、抵抗でつながった線）は、足が何も出していないときの直流の解から決めて GPU に渡す。足の出力がほかの足の入力へ回り込む回路（足どうしをつないだとき）は、まだ扱えない。
// 命令の途中の時刻、足の切り替わりの形（なまり、遅延）は出さない。それを見るのは精密版。
(function (global) {
    'use strict';
    const A = global.SimAvr, DEV = global.SimDev;
    const TARGET = 47;                          // 作業用の語 47 = ここまで進めと言われた時刻（クロックの通し番号）

    const source = (X, LUT, blocks) => A.wgsl({ live: false,
        mget: (i) => `M[${i}]`, mset: (i, v) => `M[${i}] = ${v};`, sget: (i) => `icState[${X}u + ${i}]`, sset: (i, v) => `icState[${X}u + ${i}] = ${v};`,
        table: (i) => `tab[${LUT}u + ${i}]`, adc: (ch) => `adcOf(${ch})` }) + A.prefix(/* wgsl */ `
@group(0) @binding(0) var<storage, read> tab: array<u32>;
@group(0) @binding(1) var<storage, read_write> icState: array<u32>;
@group(0) @binding(2) var<storage, read> ctl: array<u32>;       // 0 = 進めるクロックの数、1 = 記録を残さない、2 = 外からの値、3 = 外が強く決めている足、8〜23 = ADC の値
@group(0) @binding(3) var<storage, read_write> hits: array<u32>;        // 番地ごとの、解釈実行した回数の目安（翻訳する所を選ぶ）
var<workgroup> M: array<u32, ${A.MEM}>;
fn adcOf(ch: u32) -> u32 {                 // ADC の値: 足が出していればその値、外が決めていなくてプルアップがあれば High、ほかは外の直流の解
    if (ch < 6u) {
        let b = 256u << ch;
        if ((M[37] & b) != 0u) { return select(0u, 1023u, (M[36] & b) != 0u); }
        if ((M[38] & b) != 0u && (ctl[3] & b) == 0u) { return 1023u; }
    }
    return ctl[8u + ch];
}
var<private> cnt: u32;                      // 実行した命令の数
var<private> itp: u32;                      // 次の 1 命令は解釈実行する
${blocks ? `@group(0) @binding(4) var<storage, read> btab: array<u32>;      // 番地 → 塊の番号 | 最長のクロック数 << 16
fn blk(id: u32) {
    switch (id) {
${blocks}
        default: {}
    }
}` : ''}
@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) li: u32) {
    for (var i = li; i < ${A.MEM}u; i += 64u) { M[i] = icState[${X}u + i]; }
    workgroupBarrier();
    if (li == 0u) {
        BX = ${X}u;
        load();
        cnt = M[5];
        M[41] = ctl[2]; M[42] = ctl[3];
        if (M[4] == 0u) { M[${TARGET}] = cyc; }
        let goal = M[${TARGET}] + ctl[0];
        M[${TARGET}] = goal;
        let logOn = ctl[1] == 0u;
        let rst = (ctl[2] & 0x4000u) == 0u;
        if (rst || M[4] == 0u) { if (rst) { cyc = goal; } boot(); }      // /RESET が Low の間は止まっている
        chk = 1u; pins();
        for (;;) {
            if (i32(cyc - goal) >= 0) { break; }
            if (chk == 1u || i32(cyc - nxt) >= 0) {
                service();
                if (slp == 1u && chk == 0u) { cyc = select(goal, nxt, i32(nxt - goal) < 0); continue; }
            }
            acc = 0u;
            ${blocks ? `if (chk == 0u && itp == 0u && !logOn) {
                let t = btab[pc]; let far = cyc + (t >> 16u);
                if (t != 0u && i32(far - nxt) <= 0 && i32(far - goal) <= 0) { blk(t & 65535u); post(); continue; }
                if (t == 0u) { hits[pc] += 1u; }
            }
            itp = 0u;` : 'if ((cnt & 15u) == 0u) { hits[pc] += 1u; }'}
            if (logOn) { icState[${X + A.LOG}u + (cnt & 63u)] = pc; }
            cnt++;
            exec(tab[${LUT}u + pc]);
            post();
        }
        tsyncM(tmask()); pins();
        M[5] = cnt;
        save();
    }
    workgroupBarrier();
    for (var i = li; i < ${A.MEM}u; i += 64u) { icState[${X}u + i] = M[i]; }
}
`);

    // ---- 直流の解（ニュートン法、倍精度）。drive(素子の番号) → IC の足の { g, v }（g [mA/V] で v へ引く）か null。sw(番号) → スイッチが入っているか
    function solver(f) {
        const T = global.SimEngine.TYPE, NONE = 0xffffffff, floating = (n) => f.nodeC[n] > 0;
        const ix = new Map(), nodes = [];
        for (let n = 0; n < f.N; n++) if (floating(n)) { ix.set(n, nodes.length); nodes.push(n); }
        const n = nodes.length, XM = 50, hasOp = f.partType.some(t => t === T.OPGM);
        const smax = (a, b) => { const d = a - b, r = Math.sqrt(d * d + 0.0025); return [0.5 * (a + b + r), 0.5 * (1 + d / r)]; };
        return (drive, sw, v0) => {
            const v = v0 ? Float64Array.from(v0) : new Float64Array(n).fill(2.5), cur = new Float64Array(f.EP);
            const V = (k) => (ix.has(k) ? v[ix.get(k)] : f.nodeFixed[k]);
            // オペアンプは利得が大きく、いきなり解くと行き過ぎを繰り返すので、利得を小さくした所から順に上げる
            let ok = false;
            for (const gain of hasOp ? [1e-4, 1e-3, 1e-2, 0.1, 1] : [1]) {
                ok = false;
                for (let it = 0; it < 400 && !ok; it++) {
                    const J = Array.from({ length: n }, () => new Float64Array(n + 1));
                    for (let k = 0; k < n; k++) { J[k][k] = -1e-7; J[k][n] = -1e-7 * v[k]; }          // 浮いている接点は 0 V へ（10 GΩ）
                    // a から b へ流れる電流 I と、接点ごとの微分 [[接点, dI/dV], …]
                    const add = (a, b, I, ds) => { for (const [nd, s] of [[a, -1], [b, 1]]) { const r = ix.get(nd); if (r === undefined) continue; J[r][n] += s * I; for (const [m, g] of ds) { const c = ix.get(m); if (c !== undefined) J[r][c] += s * g; } } };
                    for (let p = 0; p < f.EP; p++) {
                        const t = f.partType[p], a = f.partA[p], b = f.partB[p], va = V(a), vb = V(b), p0 = f.partP0[p], p1 = f.partP1[p], p2 = f.partP2[p];
                        let I = 0;
                        if (t === T.RESISTOR || (t === T.SWITCH && sw(f.partG[p]))) { const g = 1 / p0; I = (va - vb) * g; add(a, b, I, [[a, g], [b, -g]]); }
                        else if (t === T.VSRC) { const g = 1 / p0; I = (va - vb - p1) * g; add(a, b, I, [[a, g], [b, -g]]); }
                        else if (t === T.DIODE) {
                            const x = (va - vb) / p1, e = p0 * Math.exp(Math.min(x, XM)), g = e / p1 + 1e-9;
                            I = (x > XM ? e * (1 + x - XM) : e) - p0; add(a, b, I, [[a, g], [b, -g]]);
                        } else if (t === T.OPGM) {
                            const G = f.partG[p], D = f.partD[p], gm = p1 * gain, th = Math.tanh(gm * (V(G) - V(D)) / p2), s = gm * (1 - th * th), g = 1 / p0;
                            I = g * (va - vb) - p2 * th; add(a, b, I, [[a, g], [b, -g], [G, -s], [D, s]]);
                        } else if (t === T.OPOUT) {
                            const G = f.partG[p], D = f.partD[p], g = 1 / p0, m1 = smax(V(G), V(D) + p2), m2 = smax(-m1[0], p1 - vb);
                            I = g * (va + m2[0]); add(a, b, I, [[a, g], [b, -g * (1 - m2[1])], [G, -g * m2[1] * m1[1]], [D, -g * m2[1] * (1 - m1[1])]]);
                        } else if (t === T.PIN && a !== NONE) { const d = drive(p); if (d) { I = d.g * (va - d.v); add(a, b, I, [[a, d.g]]); } }
                        cur[p] = I;
                    }
                    for (let c = 0; c < n; c++) {
                        let q = c;
                        for (let r = c + 1; r < n; r++) if (Math.abs(J[r][c]) > Math.abs(J[q][c])) q = r;
                        [J[c], J[q]] = [J[q], J[c]];
                        const d = J[c][c] || -1e-15;
                        for (let r = 0; r < n; r++) if (r !== c && J[r][c] !== 0) { const m = J[r][c] / d; for (let k = c; k <= n; k++) J[r][k] -= m * J[c][k]; }
                    }
                    let mx = 0;
                    for (let k = 0; k < n; k++) { const d = Math.max(-0.5, Math.min(0.5, -J[k][n] / (J[k][k] || -1e-15))); v[k] += d; mx = Math.max(mx, Math.abs(d)); }
                    ok = mx < 1e-7;
                }
            }
            const vNode = new Float32Array(f.N);
            for (let k = 0; k < f.N; k++) vNode[k] = V(k);
            return { ok, v, vNode, cur };
        };
    }

    async function createAvr(device, f, opt = {}) {
        const T = global.SimEngine.TYPE, i = f.ic.ext.findIndex(e => e.kind === DEV.KIND.AVR);
        if (i < 0 || f.ic.NI !== 1) throw new Error('createAvr: ATmega328P が 1 個だけの基板で使えます');
        if (f.partType.some(t => t === T.NMOS)) throw new Error('createAvr: トランジスタのある回路は未対応です');
        const t0 = performance.now(), { def, stateLen: STATE } = f.ic, X = f.ic.ext[i].off, defF = new Float32Array(def.buffer), par = def[8 * i + 4], cycNs = 1e9 / A.CLOCK;
        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST;
        const buf = (data, usage) => { const b = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true }); new Uint32Array(b.getMappedRange()).set(data); b.unmap(); return b; };
        const state0 = new Uint32Array(STATE), old = opt.init?.ic;
        if (old?.length === STATE) { state0.set(old); state0[X + TARGET] = state0[X + A.W.CYC]; }        // 精密版から続ける（状態の並びは同じ）
        if (opt.poke) opt.poke(state0, X);
        const ctl = new Uint32Array(24);
        const defBuf = buf(def, S | DST), stateBuf = buf(state0, S | SRC | DST), ctlBuf = buf(ctl, S | DST);
        const LUT = def[8 * i + 2], hitBuf = buf(new Uint32Array(16384), S | SRC | DST);
        async function build(blocks, btab) {
            const src = source(X, LUT, blocks), code = opt.patch ? opt.patch(src, !!blocks) : src, mod = device.createShaderModule({ code, label: 'avr' });
            const errs = (await mod.getCompilationInfo()).messages.filter(m => m.type === 'error');
            if (errs.length) throw new Error('createAvr: ' + errs.map(m => `${m.lineNum}:${m.linePos} ${m.message} 「${code.split('\n')[m.lineNum - 1]?.trim().slice(0, 160)}」`).slice(0, 5).join(' / '));
            const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: mod, entryPoint: 'main' } });
            return { code, pipeline, btab, group: device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [defBuf, stateBuf, ctlBuf, hitBuf, ...(btab ? [btab] : [])].map((buffer, binding) => ({ binding, resource: { buffer } })) }) };
        }
        const plain = await build(null, null); let prog = plain, dead = false;
        // ---- 翻訳（sim/avr.js の translate）。解釈実行の版で走り始め、裏で組み立てて、できたら差し替える（状態の並びは同じ）
        // 頭にする番地: 0 番地と割り込みの飛び先（から静的にたどれる所）。それで足りない所（関数ポインター、上限で入らなかった所）は、解釈実行した回数の多い番地を足して作り直す
        let lutNow = def.slice(LUT, LUT + 24576), gen = 0, hot = [], tuning = null, tunes = 0; const tune = { traces: 0, instrs: 0, ms: 0, left: 0 };
        async function retune() {
            const g = gen, ts = performance.now(), w = (a) => (lutNow[16384 + (a >> 1)] >>> (16 * (a & 1))) & 0xffff;
            const heads = [...hot, 0]; for (let v = 1; v < 26; v++) heads.push(2 * v);
            const t = A.translate(w, heads, { cap: opt.cap ?? 3000 }), bt = buf(t.table, S);
            const p = await build(A.prefix(t.code), bt).catch((err) => { console.warn(`翻訳できませんでした（解釈実行のまま続ける）: ${err.message}`); return null; });
            if (!p || g !== gen || dead) { bt.destroy(); return; }
            const old = prog; prog = p; old.btab?.destroy();
            device.queue.writeBuffer(hitBuf, 0, new Uint32Array(16384)); lastCnt = null; lastHits = performance.now();       // ここまでの記録は前の版のもの。残すと、抜けがあると誤解して作り直す
            Object.assign(tune, { traces: t.traces, instrs: t.instrs, left: t.left, ms: Math.round(performance.now() - ts) }); tunes++;
        }
        const startTune = () => { if (opt.translate !== false && !tuning) tuning = retune().finally(() => { tuning = null; }); return tuning; };
        // 翻訳の抜けを見る: ときどき hits を読み、解釈実行が 1 割を超えていたら、多い順に 200 か所を頭に足す
        let lastHits = performance.now(), lastCnt = 0;
        async function checkHits(count) {
            if (prog === plain || tuning || dead || tunes > 5 || performance.now() - lastHits < 3000) return;
            lastHits = performance.now();
            if (lastCnt === null) { lastCnt = count; device.queue.writeBuffer(hitBuf, 0, new Uint32Array(16384)); return; }
            const ran = (count - lastCnt) >>> 0, g = gen; lastCnt = count;
            const rb = device.createBuffer({ size: hitBuf.size, usage: DST | GPUBufferUsage.MAP_READ }), enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(hitBuf, 0, rb, 0, hitBuf.size); enc.clearBuffer(hitBuf); device.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ); const h = new Uint32Array(rb.getMappedRange().slice(0)); rb.destroy();
            const total = h.reduce((x, y) => x + y, 0);
            if (g !== gen || total < 0.1 * ran || !total) return;
            const list = [...h.keys()].filter(a => h[a]).sort((x, y) => h[y] - h[x]).slice(0, 200), fresh = list.filter(a => !hot.includes(a));
            if (fresh.length) { hot = [...new Set([...list, ...hot])].slice(0, 600); startTune(); }
        }
        const t1 = performance.now();

        // ---- 足と、直流の解
        const pinOf = new Map(), byBit = new Map(); let vccPart = -1, gndPart = -1;
        for (let p = 0; p < def[8 * i + 1]; p++) {
            const o = def[8 * i] + 4 * p, [node, role, bit, part] = def.subarray(o, o + 4);
            if (part === 0xffffffff) continue;
            if (role === 2) vccPart = part; else if (role === 3) gndPart = part;
            else { const b = role === 4 ? bit >> 8 : bit; pinOf.set(part, b); byBit.set(b, node); }
        }
        const solve = solver(f), gH = defF[par + 4], gL = defF[par + 6], VDD = Math.max(...f.nodeFixed), RPULL = 35;
        let swBits = 0; const memo = new Map(); let guess = null;
        // 足の状態（出す値、出すか、プルアップ）での解。force = 出していない足を全部、弱く High / Low へ引いてみる（外が強く決めているかを調べる）
        function dc(out, oe, pull, force = null) {
            const key = `${out & oe}|${oe}|${pull}|${force}|${swBits}`;
            let r = memo.get(key);
            if (r) return r;
            r = solve((p) => { const b = pinOf.get(p); if (b === undefined) return null; const m = 1 << b; if (oe & m) return out & m ? { g: gH, v: VDD } : { g: gL, v: 0 }; if (force !== null) return { g: 1 / RPULL, v: force ? VDD : 0 }; return pull & m ? { g: 1 / RPULL, v: VDD } : null; }, (k) => (swBits >> k) & 1, guess);
            if (r.ok) guess = r.v; else console.warn('createAvr: 直流の解が収束しませんでした', key);
            if (memo.size > 500) memo.clear();
            memo.set(key, r);
            return r;
        }
        const bitsHigh = (r) => { let v = 0; for (const [b, n] of byBit) if (r.vNode[n] > VDD / 2) v |= 1 << b; return v; };
        function refreshInputs() {
            const free = dc(0, 0, 0), up = dc(0, 0, 0, 1), dn = dc(0, 0, 0, 0);
            ctl[2] = bitsHigh(free); ctl[3] = (bitsHigh(dn) | (~bitsHigh(up) & A.PINMASK)) >>> 0;
            for (let c = 0; c < 6; c++) { const n = byBit.get(8 + c); ctl[8 + c] = n === undefined ? 0 : Math.min(1023, Math.floor(free.vNode[n] / VDD * 1024)); }
            ctl[8 + 14] = Math.round(1.1 / VDD * 1024); ctl[8 + 8] = 352;          // 内部の 1.1 V、温度センサー（約 25 ℃）
            device.queue.writeBuffer(ctlBuf, 0, ctl);
        }
        // PWM の足: 出力の High の割合（タイマーの設定から）。[足のビット, 割合]
        function pwmPins(st) {
            const io = (a) => st[X + 64 + a], list = [];
            const go = (n, base, wgmHi, ocr, top8) => {
                const ra = io(base), rb = io(base + 1), m = (ra & 3) | wgmHi(rb);
                if (!(rb & 7)) return;
                const w16 = (a) => io(a) | (io(a + 1) << 8);
                let top = 255, pwm = !!(m & 1);
                if (n === 1) { pwm = m !== 0 && m !== 4 && m !== 12 && m !== 13; top = m < 4 ? (256 << (m - 1)) - 1 : m < 8 ? (256 << (m - 5)) - 1 : m & 1 ? w16(0x88) : w16(0x86); }
                else if (m & 4) top = io(base + 3);
                if (!pwm || !top) return;
                const dual = n === 1 ? m < 4 || (m >= 8 && m < 12) : (m & 3) === 1;
                [[ra >> 6, ocr[0]], [(ra >> 4) & 3, ocr[1]]].forEach(([com, [reg, bit]], ch) => {
                    if (com < 2) return;
                    const c = n === 1 ? w16(reg) : io(reg), d = Math.min(1, dual ? c / top : (c + 1) / (top + 1));
                    list.push([bit, com === 2 ? d : 1 - d]);
                });
            };
            go(0, 0x44, (b) => (b >> 1) & 4, [[0x47, 22], [0x48, 21]]);
            go(1, 0x80, (b) => (b >> 1) & 12, [[0x88, 1], [0x8a, 2]]);
            go(2, 0xb0, (b) => (b >> 1) & 4, [[0xb3, 3], [0xb4, 19]]);
            return list.filter(([b]) => (st[X + A.W.OE] >> b) & 1);
        }
        function view(st, span) {
            let out = st[X + A.W.OUT], oe = st[X + A.W.OE]; const pull = st[X + A.W.PULL], pwm = pwmPins(st);
            for (const [b] of pwm) out &= ~(1 << b);
            const base = dc(out, oe, pull), vNode = Float32Array.from(base.vNode), cur = Float64Array.from(base.cur);
            for (const [b, d] of pwm) { const r = dc(out | (1 << b), oe, pull); for (let k = 0; k < vNode.length; k++) vNode[k] += d * (r.vNode[k] - base.vNode[k]); for (let k = 0; k < cur.length; k++) cur[k] += d * (r.cur[k] - base.cur[k]); }
            // 電源の足: 足から押し出した分と、中身の消費（16 MHz で動いているとき 約 9 mA、アイドルで眠っているとき 約 2 mA）
            let up = 0, down = 0;
            for (const [p] of pinOf) if (cur[p] < 0) up -= cur[p]; else down += cur[p];
            const icc = st[X + A.W.FLAG] & 2 ? 2 : 9;
            if (vccPart >= 0) cur[vccPart] = up + icc;
            if (gndPart >= 0) cur[gndPart] = -(down + icc);
            return { vNode, partAcc: Float32Array.from(cur, c => c * span) };
        }

        const fifos = [DEV.ftNew(X + A.FT, 'シリアル')], writeState = (off, data) => device.queue.writeBuffer(stateBuf, off * 4, data);
        let done = 0, tNow = 0, lastState = state0;
        const chunk = opt.chunk ?? 160000;       // 1 回のディスパッチで進めるクロック（10 ms）
        async function run(n, { read = true } = {}) {
            const ts = performance.now(), count = n > 0 ? Math.max(1, Math.ceil(n / chunk)) : 0, each = count ? Math.ceil(n / count) : 0;
            const enc = device.createCommandEncoder();
            if (count) {
                ctl[0] = each; device.queue.writeBuffer(ctlBuf, 0, ctl);
                const pass = enc.beginComputePass(); pass.setPipeline(prog.pipeline); pass.setBindGroup(0, prog.group);
                for (let k = 0; k < count; k++) pass.dispatchWorkgroups(1);
                pass.end(); done += count * each;
            }
            const out = { cycles: count * each, halves: 2 * count * each };
            if (!read) { device.queue.submit([enc.finish()]); await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - ts; return out; }
            const rb = device.createBuffer({ size: STATE * 4, usage: DST | GPUBufferUsage.MAP_READ });
            enc.copyBufferToBuffer(stateBuf, 0, rb, 0, STATE * 4);
            device.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ);
            out.icState = new Uint32Array(rb.getMappedRange().slice(0)); rb.unmap(); rb.destroy();
            for (const d of fifos) DEV.ftServe(d, out.icState, writeState);
            lastState = out.icState;
            checkHits(lastState[X + A.W.COUNT]).catch(() => {});
            out.ms = performance.now() - ts;
            return out;
        }
        refreshInputs();
        async function advance(ns) {
            tNow += ns;
            const out = await run(Math.max(0, Math.ceil(tNow / cycNs) - done)), tv = performance.now(), w = view(out.icState, ns);
            return { ticks: out.halves, ms: out.ms, jsMs: performance.now() - tv, ns, ...w, icState: out.icState, tNs: tNow };
        }
        const setBits = (b) => { if (b === swBits) return; swBits = b; refreshInputs(); };
        const buffers = [defBuf, stateBuf, ctlBuf, hitBuf];
        startTune();
        return { kind: 'proc', mcu: true, coarse: true, copies: 1, dt: cycNs / 2, halfNs: cycNs / 2, N: f.N, EP: f.EP, advance, run, fifos, writeIcState: writeState, voltage: (o, n) => o.vNode[n],
            setAllInputs: (fn) => { let b = 0; for (let k = 0; k < Math.min(32, f.inputs); k++) if (fn(k)) b |= 1 << k; setBits(b); },
            setInput: (k, on) => setBits(on ? swBits | (1 << k) : swBits & ~(1 << k)),
            readIcState: async (full) => (full ? (await run(0)).icState : lastState),
            // 精密版へ渡す状態: 状態の並びは同じ。足の入出力の段だけ「最初の刻み」にする
            handoff: async () => { const st = (await run(0)).icState.slice(); st[def[8 * i + 3]] = 0; st[X + A.W.WAIT] = new Uint32Array(new Float32Array([cycNs]).buffer)[0]; return { ic: st, vNode: view(st, 1).vNode, tNs: tNow, pc: st[X] }; },
            // 書き込み直して、電源投入からやり直す（確認の式用）。poke(状態, X) で始めの中身を置ける
            burn: (lut, poke) => { device.queue.writeBuffer(defBuf, def[8 * i + 2] * 4, lut); const st = new Uint32Array(STATE); poke?.(st, X); writeState(0, st); fifos[0] = DEV.ftNew(X + A.FT, 'シリアル'); done = 0; tNow = 0;
                lutNow = lut; gen++; hot = []; tunes = 0; lastCnt = 0; prog.btab?.destroy(); prog = plain; device.queue.writeBuffer(hitBuf, 0, new Uint32Array(16384)); return (tuning ?? Promise.resolve()).then(startTune); },
            // 1 回に進めてよい時間 [ns] の下限（画面の調節用）。翻訳の版の 100 ms ぶんは GPU で 約 25 ms、解釈実行の 15 ms ぶんは 約 50 ms
            get minCapNs() { return prog !== plain ? 1e8 : 1.5e7; },
            // 翻訳の版ができるのを待つ（確認の式用）、翻訳の大きさと組み立ての時間
            tuned: async () => { while (tuning) await tuning; return { ...tune, on: prog !== plain }; }, get tune() { return { ...tune, on: prog !== plain, busy: !!tuning }; },
            setLog: (on) => { ctl[1] = on ? 0 : 1; device.queue.writeBuffer(ctlBuf, 0, ctl); },
            report: { cycles: [], prepMs: { table: 0, shader: Math.round(t1 - t0), view: Math.round(performance.now() - t1) } }, hitBuf, get source() { return prog.code; }, icExt: f.ic.ext, cpu: 'avr', dc,
            get tNs() { return tNow; }, get simNs() { return done * cycNs; }, vramBytes: buffers.reduce((s, b) => s + b.size, 0), destroy: () => { dead = true; prog.btab?.destroy(); buffers.forEach(b => b.destroy()); } };
    }
    if (global.SimEngine) global.SimEngine.createAvr = createAvr;
})(typeof window !== 'undefined' ? window : globalThis);

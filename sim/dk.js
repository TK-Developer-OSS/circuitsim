// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// DK 法（ニュートン法を非線形の素子のポートだけにかける版）の集中定数のエンジン。アナログの基板（オペアンプ、ダイオード、コンデンサ、電源）用。
//   const e = await SimEngine.createDK(device, SimEngine.flatten(circuit), { dt, batchCap, probes, maxIt, stepTol, maxStep, initV });
// 画面からの使い方は SimEngine.create と同じ（runBatch、voltage、setPart、settle、destroy）。
//
// 考え方（音の回路のシミュレーターでよく使う「DK 法」= 離散化した K 法）:
//   後退オイラーで離散化した接点の式を、線形な部分と非線形な部分に分ける。
//     A·v + P·i(p) = H·x          v = 接点の電圧（GND など一定の接点も含める。その行は v_f = x_f）
//     p = Q·v                      p = 非線形の素子のポートの電圧（ダイオードの両端、オペアンプの入力の差など）
//   A（抵抗、コンデンサの C/dt、電源の内部抵抗、接点の浮遊容量、オペアンプの線形の部分）は、刻みとつまみが決まれば一定。
//   x = （前の刻みの電圧、電源の起電力）。P = 非線形の素子の電流が出入りする接点。
//   前もって M = A⁻¹·H、Z = A⁻¹·P、K = Q·Z を求めておくと、1 刻みは
//     1. 線形の予測  v_lin = M·x、p_lin = Q·v_lin（行列とベクトルの積。全スレッドで分ける）
//     2. ポートだけのニュートン法  p − p_lin + K·i(p) = 0（ヤコビアン = 1 + K·∂i/∂p、大きさ = ポートの数）
//     3. 接点の電圧  v = v_lin − Z·i(p)
//   つまみ（可変抵抗）や電源の内部抵抗を変えたときだけ、A を組み立て直して解き直す（前計算のシェーダー）。
//   集中定数の版（create）は毎刻み、毎反復に接点の数の大きさの行列を組み立てて消去していた（オーバードライブの基板で 1 刻み 81 µs）。
//
// 使える素子: 抵抗、ダイオード、コンデンサ、電圧源、オペアンプ、トランジスタ、MOSFET、スイッチ、接点（リレー、アナログスイッチ）、IC の端子。配線素子のある回路は止まる。
// 大きさの上限: 行列と表が 1 つのワークグループの共有メモリに載ること（RTX 3060 Ti で 32 KB。接点なら 45 前後）。載らなければ理由つきで止まる。
//
// トランジスタ: エバース・モルの輸送の形。非線形の素子はダイオード 2 本（ベース → エミッタ、ベース → コレクタ）だけで、コレクタ → エミッタの電流は
//   「ダイオードの電流 × 倍率」。だから P の列に、ダイオード自身の +1 / −1 に加えて、コレクタとエミッタに ±倍率 を入れれば済む（ポートは増えない）。フォトカプラも同じ形。
// MOSFET: i = h(ゲート − ソース) − h(ゲート − ドレイン)、h(u) = k/2·max(0, u − しきい値)²。三極管領域も飽和も、向きの入れ替わりも、この 1 本の式で済む。
// IC（表、状態機械、555、コンパレーター、リレー）: 刻みの始めの電圧で中身を 1 回進め、出力を決めてから、その刻みを解く（伝搬遅延 = 1 刻み）。
//   押し引きする出力 = 起電力が変わる電圧源（行列は変わらない）。引き込むだけ・3 状態・TTL の出力と、接点 = 強さが変わる 1 ポートの素子。
//   相手が IC の入力だけの線は、行列に入れない（電圧 = 出力の電圧）。これで、IC の多い回路でも接点の数が増えない。
//   電源の足には、前の刻みに出力が押し出した電流を流し込む（電池の減りや、レギュレーターを通る電流に出る）。
(function dkFactory(global) {
    'use strict';
    const SE = global.SimEngine;
    const T = SE.TYPE;
    const WG = 32;
    const CHUNK = 1024;            // 1 回のディスパッチの刻み数の上限（長いディスパッチは GPU のドライバーに止められる）
    const NONE = 0xffffffff;
    const lit = (x) => { const s = String(Math.fround(x)); return /[.eE]/.test(s) ? s : s + '.0'; };

    async function compile(device, code, label) {
        const module = device.createShaderModule({ code, label });
        const info = await module.getCompilationInfo();
        const errs = info.messages.filter(m => m.type === 'error');
        if (errs.length) throw new Error(`WGSL(${label}): ` + errs.map(m => `${m.lineNum}: ${m.message}`).join('\n'));
        return module;
    }

    const DRV = 0x40000000;        // IC の表の接点の番号に付ける印: 行列の外の線（IC の出力だけで決まる）。下の 16 ビット = 起電力の表の番号
    // 3 状態の出力を持つ IC の「出力を有効にする足」が、どれも一定の接点につながっているとき、いつも有効な出力のビット列を返す。決まらなければ 0
    function alwaysOn(kind, src, variant, inNode, f) {
        const level = (b) => { const n = inNode(b); return n === undefined ? null : n === NONE ? 1 : f.nodeC[n] > 0 ? null : f.nodeFixed[n] > 1 ? 1 : 0; };
        if (kind === 1) return variant >= 3 ? 0xffffffff : [9, 10].every((b) => inNode(b) === undefined || level(b) === 0) ? 0xffffffff : 0;
        const at = src.indexOf('en =');
        if (at < 0) return 0xffffffff;
        const ex = src.slice(at + 4).split(';')[0], bits = [...ex.matchAll(/B\((\d+)u\)/g)].map((m) => +m[1]);
        const lets = /\(i >> (\d+)u\)/.exec(ex);              // 125 / 126 / 253: 有効の足が並んでいる
        if (lets) for (let k = 0; k < 4; k++) if (inNode(+lets[1] + k) !== undefined) bits.push(+lets[1] + k);
        let word = 0;
        for (const b of bits) { const v = level(b); if (v === null) return 0; word |= v << b; }
        const js = ex.replace(/(\d+)u/g, '$1').replace(/B\((\d+)\)/g, '((i >> $1) & 1)');
        return new Function('i', 'select', `return (${js}) >>> 0;`)(word, (x, y, c) => (c ? y : x));
    }
    // 回路を DK 法の表にする（ホストでするのは、素子と接点の番号の並べ替えだけ。数値の計算は GPU）
    function plan(f) {
        const EP = f.EP, NI = f.ic?.NI ?? 0, LOGIC = global.SimLogic;
        if (f.EL) throw new Error('createDK: 配線素子のある回路は未対応です');
        const KINDS = new Set([0, 1, 4, 15, 16, 17, 18]);
        for (const e of f.ic?.ext ?? []) if (!KINDS.has(e.kind)) throw new Error('createDK: CPU やメモリのある回路は未対応です');
        const ok = new Set([T.RESISTOR, T.DIODE, T.CAP, T.VSRC, T.OPGM, T.OPOUT, T.NMOS, T.PMOS, T.BJT, T.SWITCH, T.PIN, T.CONTACT]);
        for (let p = 0; p < EP; p++) if (!ok.has(f.partType[p])) throw new Error(`createDK: 種類 ${f.partType[p]} の素子は未対応です`);
        const def = NI ? f.ic.def.slice() : new Uint32Array(8), defF = new Float32Array(def.buffer);
        const floating = (n) => f.nodeC[n] > 0;
        // ---- どの接点を行列に入れるか: 固定の接点と、IC の端子でない部品（か、IC の電源の足）につながる接点
        const used = new Uint8Array(f.N), drivers = Array.from({ length: f.N }, () => []);
        const gated = (t) => t === T.NMOS || t === T.PMOS || t === T.BJT || t === T.OPGM || t === T.OPOUT;
        for (let p = 0; p < EP; p++) {
            const t = f.partType[p];
            if (t === T.PIN) continue;
            used[f.partA[p]] = used[f.partB[p]] = 1;
            if (gated(t)) used[f.partG[p]] = 1;
            if (t === T.OPGM || t === T.OPOUT) used[f.partD[p]] = 1;
            if (f.xfer?.[p]) used[f.xfer[p][0]] = used[f.xfer[p][1]] = 1;
        }
        for (let n = 0; n < f.N; n++) if (!floating(n)) used[n] = 1;
        const outs = [];           // IC の出力の足 { ic, at（def の中の位置）, node, bit, p, mode }
        for (let i = 0; i < NI; i++) {
            const h = 8 * i, at0 = def[h], np = def[h + 1], par = def[h + 4], ext = f.ic.ext[i], kind = ext.kind;
            for (const w of [5, 6]) if (def[h + w] !== NONE) used[def[h + w]] = 1;
            const inNode = (b) => { for (let k = 0; k < np; k++) if (def[at0 + 4 * k + 1] === 0 && def[at0 + 4 * k + 2] === b) return def[at0 + 4 * k]; return undefined; };
            const on = kind === 1 || kind === 15 ? alwaysOn(kind, LOGIC?.SEQ[ext.variant] ?? '', def[def[h + 2]], inNode, f) : 0xffffffff;
            const oc = defF[par + 22] > 0.5, ttl = !(defF[par + 16] > 0.5) && kind !== 16;
            for (let k = 0; k < np; k++) {
                const at = at0 + 4 * k, role = def[at + 1], node = def[at], bit = def[at + 2] & 255;
                if (role === 4) throw new Error('createDK: 入力と出力を兼ねる足のある IC は未対応です');
                if (role !== 1 || node === NONE) continue;
                const o = { ic: i, at, node, bit, p: def[at + 3], oc: oc || (kind === 16 && (bit & 1) === 1), tri: !((on >>> bit) & 1), ttl, par };
                outs.push(o); drivers[node].push(o);
            }
        }
        for (const d of drivers) if (d.length > 1) used[d[0].node] = 1;            // 2 つ以上の出力がつながった線は、行列で解く
        const map = new Uint32Array(f.N).fill(NONE), order = [];
        for (let n = 0; n < f.N; n++) if (used[n]) { map[n] = order.length; order.push(n); }
        const N = order.length;
        // ---- 非線形の素子と、起電力の表
        const ports = [], nl = [], src = [], srcOf = new Uint32Array(Math.max(1, EP)).fill(NONE), nlOf = new Uint32Array(Math.max(1, EP)).fill(NONE);
        const port = (a, b, kind, slot = 0) => { ports.push([map[a], map[b], kind, nl.length, slot]); return ports.length - 1; };      // 素子の番号（これから nl に足す番号）と、その素子の何本目か
        const push = (p, p0, p1 = NONE, x = [NONE, 0, 0, 0]) => { nlOf[p] = nl.length; nl.push([p, p0, p1, x]); return nl.length - 1; };
        const gnd = order.findIndex((n) => !floating(n) && f.nodeFixed[n] === 0);
        for (let p = 0; p < EP; p++) {
            const t = f.partType[p], a = f.partA[p], b = f.partB[p], g = f.partG[p], d = f.partD[p];
            if (t === T.DIODE) {
                let x;
                if (f.xfer?.[p]) x = [map[f.xfer[p][0]], map[f.xfer[p][1]], f.xfer[p][2], 0];
                // トランジスタの 3 個組（輸送、ベース → エミッタ、ベース → コレクタ）
                for (const k of [1, 2]) if (p >= k && f.partType[p - k] === T.BJT && (k === 1 || f.partType[p - 1] === T.DIODE)) {
                    const q = p - k, gain = f.partP0[q] / f.partP0[p], from = (f.partP2[q] > 0) === (k === 1);      // NPN のベース → エミッタ: コレクタから流れ出す
                    x = from ? [map[f.partA[q]], map[f.partB[q]], gain, 0] : [map[f.partB[q]], map[f.partA[q]], gain, 0];
                }
                push(p, port(a, b, 'd'), NONE, x);
            }
            else if (t === T.OPGM) push(p, port(g, d, 'op'));
            else if (t === T.OPOUT) push(p, port(g, d, 'op'), port(b, g, 'op', 1));       // (X − V−, V+ − X)
            else if (t === T.NMOS) push(p, port(g, b, 'm'), port(g, a, 'm', 1));
            else if (t === T.PMOS) push(p, port(b, g, 'm'), port(a, g, 'm', 1));
            else if (t === T.CONTACT) push(p, port(a, b, 'op'), NONE, [f.partP1[p], f.partP2[p], 1 / f.partP0[p], 1]);
            else if (t === T.VSRC) { srcOf[p] = src.length; src.push([map[a], map[b], 1 / f.partP0[p], p]); }
        }
        // ---- IC の足: 出力の行き先（def の 4 語目に、種類 << 28 | 番号。1 = 起電力、2 = 非線形の素子、3 = 行列の外の線）
        const driven = [];
        if (NI) {
            const code = new Map();
            for (const o of outs) {
                if (!used[o.node]) { driven.push(o); code.set(o.at, [3, o]); continue; }
                if (o.oc || o.tri || o.ttl) { const e = push(o.p, 0, NONE); ports.push([map[o.node], gnd, 'op', e, 0]); nl[e][1] = ports.length - 1; code.set(o.at, [2, e]); continue; }
                const r = 0.5 * (1 / defF[o.par + 4] + 1 / defF[o.par + 6]);
                srcOf[o.p] = src.length; code.set(o.at, [1, src.length]); src.push([map[o.node], gnd, 1 / r, NONE]);
            }
            for (let i = 0; i < NI; i++) {
                const h = 8 * i, par = def[h + 4];
                for (let k = 0; k < def[h + 1]; k++) {
                    const at = def[h] + 4 * k;
                    if (def[at + 1] !== 0 || def[at] === NONE) continue;
                    // TTL などの入力: 決まった電圧から抵抗で電流が流れ出す
                    if (used[def[at]] && defF[par + 8] > 1e-3 && f.ic.ext[i].kind !== 18) { code.set(at, [1, src.length]); src.push([map[def[at]], gnd, defF[par + 8], NONE]); }
                }
                def[h + 7] = NONE;
                if (def[h + 5] !== NONE && floating(def[h + 5])) { def[h + 7] = src.length; src.push([map[def[h + 5]], NONE, 0, NONE]); }      // 電源の足へ流し込む電流（g = 0）
            }
            const NS = src.length, slot = new Map();
            driven.forEach((o, j) => slot.set(o.node, NS + j));
            const place = (n) => (n === NONE ? NONE : used[n] ? map[n] : slot.has(n) ? (DRV | slot.get(n)) >>> 0 : NONE);
            for (let i = 0; i < NI; i++) {
                const h = 8 * i;
                for (let k = 0; k < def[h + 1]; k++) {
                    const at = def[h] + 4 * k, c = code.get(at);
                    def[at + 3] = !c ? 0 : c[0] === 3 ? (3 << 28 | slot.get(c[1].node)) >>> 0 : (c[0] << 28 | c[1]) >>> 0;
                    def[at] = place(def[at]);
                }
                def[h + 5] = place(def[h + 5]); def[h + 6] = place(def[h + 6]);
            }
        }
        const NE = nl.length, MP = ports.length, NS = src.length, ND = driven.length;
        return { N, EP, NE, MP, NS, ND, NI, ports, nl, src, srcOf, nlOf, map, order, driven: driven.map((o) => o.node), def, ext: f.ic?.ext ?? [], stateLen: NI ? f.ic.stateLen : 0 };
    }

    // WGSL の共通部分: 定数、バッファ、素子の式
    const head = (P, matRW) => /* wgsl */ `
const N = ${P.N}u;
const EP = ${P.EP}u;
const NE = ${P.NE}u;
const MP = ${P.MP}u;
const NS = ${P.NS}u;
const NX = ${P.N + P.NS}u;           // x = (接点の電圧, 電源の起電力)
const WG = ${WG}u;
const NONE = 0xffffffffu;
@group(0) @binding(0) var<storage, read> nodeInfo: array<vec4<f32>>;      // (浮遊容量 pF（一定の接点は 0）, 一定の電圧, プローブの番号 + 1, -)
@group(0) @binding(1) var<storage, read> partH: array<vec4<u32>>;         // (種類, a, b, g)（接点の番号は行列の番号）
@group(0) @binding(2) var<storage, read> partX: array<vec4<u32>>;         // (d, 起電力の番号, スイッチがつながっているか, 非線形の素子の番号)
@group(0) @binding(3) var<storage, read> partP: array<vec4<f32>>;         // 素子の定数（flatten の p0〜p3 のまま）
@group(0) @binding(4) var<storage, read> nlTab: array<vec4<u32>>;         // 素子 1 個 = 2 個: (部品, ポート 0, ポート 1, -)、(流れ出す接点, 流れ込む接点, 倍率（f32）, 0) か (IC, ビット, 強さ（f32）, 1)
@group(0) @binding(5) var<storage, read> portTab: array<vec4<u32>>;       // (+ の接点, − の接点, 1 回の修正の上限 [V]（f32 のビット）, 素子 | 何本目 << 16)
@group(0) @binding(6) var<storage, read> srcTab: array<vec4<u32>>;        // 起電力: (a, b, 1 ÷ 内部抵抗（f32。0 なら a へ流し込む電流）, 部品（IC が決めるものは NONE）)
@group(0) @binding(7) var<storage, ${matRW ? 'read_write' : 'read'}> mat: array<f32>;           // M（N × NX）、Z（N × NE）、K（MP × NE）
const OFF_Z = ${P.N * (P.N + P.NS)}u;
const OFF_K = ${P.N * (P.N + P.NS) + P.N * P.NE}u;
const ND = ${P.ND}u;                    // 行列の外の線（IC の出力だけで決まる）。nodeInfo の N 番から後ろ
fn isFixed(n: u32) -> bool { return nodeInfo[n].x <= 0.0; }
fn smax(a: f32, b: f32) -> vec2<f32> {           // なめらかな max（幅 50 mV）と、a による微分（engine.js と同じ）
    let d = a - b;
    let r = sqrt(d * d + 0.0025);
    return vec2<f32>(0.5 * (a + b + r), 0.5 * (1.0 + d / r));
}
// 接合の電圧の進め方（SPICE の pnjlim と同じ考え）: 順方向へ大きく動く答えは、電流の対数で縮める。指数で行き過ぎるのを防ぎ、正帰還のある回路（マルチバイブレーター）でも収束する
fn junction(u: f32, next: f32, is: f32, nvt: f32) -> f32 {
    let crit = nvt * log(nvt / (1.4142 * is));
    if (next <= crit || abs(next - u) <= 2.0 * nvt) { return next; }
    if (u <= 0.0) { return nvt * log(max(next / nvt, 1.0)); }
    let a = 1.0 + (next - u) / nvt;
    return select(crit, u + nvt * log(max(a, 1e-6)), a > 0.0);
}
fn diode(u: f32, is: f32, nvt: f32) -> vec2<f32> {   // 電流と微分（engine.js の LED と同じ。50 nVt から先は直線）
    let x = u / nvt;
    if (x > 50.0) {
        let g = is * exp(50.0) / nvt;
        return vec2<f32>(g * nvt * (1.0 + x - 50.0), g);
    }
    let ex = exp(x);
    return vec2<f32>(is * (ex - 1.0), is * ex / nvt);
}
fn hmos(u: f32, vth: f32, k: f32) -> vec2<f32> { let x = max(0.0, u - vth); return vec2<f32>(0.5 * k * x * x, k * x); }
// オペアンプの出力段の目標 = clamp(vX, V− + 落ち, V+ − 落ち) をなめらかにしたもの。u1 = X − V−、u2 = V+ − X。
// 返すのは (V− から測った目標, ∂目標/∂u1, ∂目標/∂u2)
fn opTarget(u1: f32, u2: f32, dHi: f32, dLo: f32) -> vec3<f32> {
    let m1 = smax(u1, dLo);
    let m2 = smax(-m1.x, dHi - (u1 + u2));
    let tg = -m2.x;
    let dvg = m2.y * m1.y;          // ∂目標/∂X（V+ は止めて）
    let dvb = 1.0 - m2.y;           // ∂目標/∂V+
    return vec3<f32>(tg, dvg + dvb, dvb);
}
`;

    // 前計算: A と [H | P] を組み立て、ガウス・ジョルダン法で A⁻¹·[H | P] を求めて M、Z、K を書く。ワークグループ 1 個
    const wgslPre = (P) => head(P, true) + /* wgsl */ `
struct Pre { dt: f32, capK: f32, a: f32, b: f32 }
@group(1) @binding(0) var<uniform> PR: Pre;
const CT = ${2 * P.N + P.NS + P.NE}u;      // 列: A（N）、H（N + NS）、P（NE）
const CH = N;
const CP = ${2 * P.N + P.NS}u;
var<workgroup> W: array<f32, ${P.N * (2 * P.N + P.NS + P.NE)}>;
var<workgroup> piv: u32;
fn stampG(a: u32, b: u32, g: f32) {
    if (!isFixed(a)) { W[a * CT + a] += g; W[a * CT + b] -= g; }
    if (!isFixed(b)) { W[b * CT + b] += g; W[b * CT + a] -= g; }
}
@compute @workgroup_size(${WG})
fn main(@builtin(local_invocation_index) tid: u32) {
    for (var i = tid; i < N * CT; i += WG) { W[i] = 0.0; }
    workgroupBarrier();
    if (tid == 0u) {
        for (var n = 0u; n < N; n++) {
            if (isFixed(n)) { W[n * CT + n] = 1.0; W[n * CT + CH + n] = 1.0; }
            else { let c = nodeInfo[n].x / PR.dt; W[n * CT + n] += c; W[n * CT + CH + n] += c; }
        }
        for (var p = 0u; p < EP; p++) {
            let h = partH[p];
            let q = partP[p];
            let a = h.y;
            let b = h.z;
            if (h.x == ${T.RESISTOR}u || (h.x == ${T.SWITCH}u && partX[p].z == 1u)) { stampG(a, b, 1.0 / q.x); }
            else if (h.x == ${T.CAP}u) {
                let g = q.x / (PR.dt * PR.capK);
                stampG(a, b, g);
                if (!isFixed(a)) { W[a * CT + CH + a] += g; W[a * CT + CH + b] -= g; }
                if (!isFixed(b)) { W[b * CT + CH + b] += g; W[b * CT + CH + a] -= g; }
            } else if (h.x == ${T.OPGM}u) { stampG(a, b, 1.0 / q.x); }
            else if (h.x == ${T.OPOUT}u) {          // 線形の部分 g·(out − X)、a → b
                let g = 1.0 / q.x;
                let x = h.w;
                if (!isFixed(a)) { W[a * CT + a] += g; W[a * CT + x] -= g; }
                if (!isFixed(b)) { W[b * CT + a] -= g; W[b * CT + x] += g; }
            }
        }
        for (var s = 0u; s < NS; s++) {
            let t = srcTab[s];
            let g = bitcast<f32>(t.z);
            if (t.y == NONE) { if (!isFixed(t.x)) { W[t.x * CT + CH + N + s] += 1.0; } continue; }
            stampG(t.x, t.y, g);
            if (!isFixed(t.x)) { W[t.x * CT + CH + N + s] += g; }
            if (!isFixed(t.y)) { W[t.y * CT + CH + N + s] -= g; }
        }
        for (var e = 0u; e < NE; e++) {
            let h = partH[nlTab[2u * e].x];
            // 電流の出入り口: 1 ポートの素子はそのポートの両端（IC の足の相手は GND）、ほかは部品の a → b
            var a = h.y;
            var b = h.z;
            if (h.x == ${T.PIN}u) { let pt = portTab[nlTab[2u * e].y]; a = pt.x; b = pt.y; }
            if (!isFixed(a)) { W[a * CT + CP + e] += 1.0; }
            if (!isFixed(b)) { W[b * CT + CP + e] -= 1.0; }
            let x = nlTab[2u * e + 1u];
            if (x.x != NONE && x.w == 0u) {
                if (!isFixed(x.x)) { W[x.x * CT + CP + e] += bitcast<f32>(x.z); }
                if (!isFixed(x.y)) { W[x.y * CT + CP + e] -= bitcast<f32>(x.z); }
            }
        }
    }
    workgroupBarrier();
    // ガウス・ジョルダン法（部分ピボット選択）。処理した列は書き換えず、それより右の列と、ピボットの行以外の行だけ更新する
    for (var col = 0u; col < N; col++) {
        if (tid == 0u) {
            var pv = col;
            var best = abs(W[col * CT + col]);
            for (var r = col + 1u; r < N; r++) { let a = abs(W[r * CT + col]); if (a > best) { best = a; pv = r; } }
            if (pv != col) { for (var j = col; j < CT; j++) { let t = W[col * CT + j]; W[col * CT + j] = W[pv * CT + j]; W[pv * CT + j] = t; } }
        }
        workgroupBarrier();
        let inv = 1.0 / W[col * CT + col];
        for (var j = col + 1u + tid; j < CT; j += WG) {
            let cj = W[col * CT + j] * inv;
            for (var r = 0u; r < N; r++) { if (r != col) { W[r * CT + j] -= W[r * CT + col] * cj; } }
        }
        workgroupBarrier();
    }
    for (var i = tid; i < N * (NX + NE); i += WG) {
        let r = i / (NX + NE);
        let j = i % (NX + NE);
        let x = W[r * CT + CH + j] / W[r * CT + r];
        if (j < NX) { mat[r * NX + j] = x; } else { mat[OFF_Z + r * NE + (j - NX)] = x; }
    }
    for (var i = tid; i < MP * NE; i += WG) {
        let r = i / max(NE, 1u);        // NE = 0 でも組み立てられるように（このときループは回らない）
        let e = i % max(NE, 1u);
        let pt = portTab[r];
        mat[OFF_K + i] = W[pt.x * CT + CP + e] / W[pt.x * CT + pt.x] - W[pt.y * CT + CP + e] / W[pt.y * CT + pt.y];
    }
}
`;

    // サブグループ（32 スレッド、NVIDIA のワープ）で、ポートのヤコビアンをレジスターに持ったまま消去する（opt.sg、ポート 31 本まで）。
    // スレッド j が第 j 列（j = MP は残差の列）を c0〜c{MP−1} に持ち、消去の各段でピボットの列の値を subgroupShuffle で配る。
    // 待ち合わせも共有メモリも使わない。各ポートはちょうど 1 つの素子に属するので、列 j は δ + K[・][素子]·∂i/∂p_j だけ。
    // ピボットは選ばない（答えが壊れたら、共有メモリの版でピボットを選んで解き直す）。コードはポートの数だけ展開する（レジスターに載せるため）
    const sgSolve = (P) => {
        const M = P.MP, L = [];
        L.push(`for (var r = tid; r < MP; r += WG) { var g = sP[r] - sPL[r]; for (var e = 0u; e < NE; e++) { g += sK[r * NE + e] * sI[e]; } sG[r] = g; }`);
        L.push('workgroupBarrier();');
        L.push(`let pw = portTab[min(tid, MP - 1u)].w;`);
        L.push(`let ce = pw & 0xffffu;`);
        L.push(`let dj = select(0.0, select(sD0[ce], sD1[ce], (pw >> 16u) == 1u), tid < MP);`);
        for (let r = 0; r < M; r++) L.push(`var c${r} = select(select(0.0, sK[${r}u * NE + ce] * dj + select(0.0, 1.0, tid == ${r}u), tid < MP), sG[${r}u], tid == MP);`);
        for (let col = 0; col < M; col++) {
            L.push(`{ let cj = c${col} / subgroupShuffle(c${col}, ${col}u);`);
            for (let r = 0; r < M; r++) if (r !== col) L.push(`  c${r} -= subgroupShuffle(c${r}, ${col}u) * cj;`);
            L.push('}');
        }
        for (let r = 0; r < M; r++) L.push(`let d${r} = subgroupShuffle(c${r}, ${r}u);`);
        L.push('if (tid == MP) {');
        L.push('    var bad = 0u;');
        for (let r = 0; r < M; r++) L.push(`    { let x = c${r} / d${r}; sX[${r}] = x; if (!(abs(x) < 1e30)) { bad = 1u; } }`);
        L.push('    wBadU = bad;');
        L.push(`    wNeg = (${Array.from({ length: M }, (_, r) => `u32(d${r} < 0.0)`).join(' + ')}) & 1u;`);
        L.push('}');
        return L.join('\n            ');
    };
    // 刻み: ワークグループ 1 個の中で、RUN.n 刻み回す
    const wgslTick = (P, o) => (o.sg ? 'enable subgroups;\n' : '') + head(P, false) + /* wgsl */ `
struct Run { n: u32, tick0: u32, t0: u32, ampOn: u32, capK: f32, dt: f32, a: f32, b: f32 }
@group(1) @binding(0) var<uniform> RUN: Run;
@group(1) @binding(1) var<storage, read> scales: array<f32>;
@group(1) @binding(2) var<storage, read_write> q: array<f32>;
@group(1) @binding(3) var<storage, read_write> acc: array<f32>;     // [0, EP): 部品の電荷の合計、EP: 反復の最大、EP + 1 から: プローブ（番号 × batchCap + 刻み）
const BC = ${o.batchCap}u;
const MAXIT = ${o.maxIt}u;
const TOL: f32 = ${lit(o.stepTol)};
var<workgroup> sM: array<f32, ${Math.max(1, P.N * (P.N + P.NS))}>;
var<workgroup> sZ: array<f32, ${Math.max(1, P.N * P.NE)}>;
var<workgroup> sK: array<f32, ${Math.max(1, P.MP * P.NE)}>;
var<workgroup> sV: array<f32, ${P.N}>;        // 刻みの始めの電圧（= x の前半）
var<workgroup> sE: array<f32, ${Math.max(1, P.NS + P.ND)}>;
var<workgroup> sSw: array<vec2<f32>, ${Math.max(1, P.NE)}>;     // IC の足と接点の素子: (強さ, 相手の電圧)
${P.NI ? icWgsl(P, o) : ''}
var<workgroup> sVL: array<f32, ${P.N}>;
var<workgroup> sVN: array<f32, ${P.N}>;
var<workgroup> sP: array<f32, ${Math.max(1, P.MP)}>;
var<workgroup> sPL: array<f32, ${Math.max(1, P.MP)}>;
var<workgroup> sPo: array<f32, ${Math.max(1, P.MP)}>;      // 前の刻みの始めのポートの電圧
var<workgroup> sI: array<f32, ${Math.max(1, P.NE)}>;
var<workgroup> sD0: array<f32, ${Math.max(1, P.NE)}>;
var<workgroup> sD1: array<f32, ${Math.max(1, P.NE)}>;
const JW = ${P.MP + 1}u;                       // ヤコビアンの行の幅（最後の列 = 残差）
var<workgroup> sJ: array<f32, ${Math.max(1, P.MP * (P.MP + 1))}>;
var<workgroup> sAcc: array<f32, ${Math.max(1, P.EP)}>;
var<workgroup> wStep: atomic<u32>;
var<workgroup> wBad: atomic<u32>;
var<workgroup> wBadU: u32;
var<workgroup> sX: array<f32, ${Math.max(1, P.MP)}>;
var<workgroup> sG: array<f32, ${Math.max(1, P.MP)}>;
var<workgroup> wNeg: u32;                      // ヤコビアンの行列式が負か
var<workgroup> wDone: u32;
var<workgroup> wIt: u32;

// 非線形の素子 e の電流と、ポートの電圧による微分（ポート 0、ポート 1）を sI、sD0、sD1 に書く
fn evalNl(e: u32) {
    let t = nlTab[2u * e];
    let h = partH[t.x];
    let q = partP[t.x];
    let u = sP[t.y];
    if (h.x == ${T.DIODE}u) { let c = diode(u, q.x, q.y); sI[e] = c.x; sD0[e] = c.y; sD1[e] = 0.0; }
    else if (h.x == ${T.OPGM}u) {
        let th = tanh(clamp(q.y * u / q.z, -15.0, 15.0));
        sI[e] = -q.z * th; sD0[e] = -q.y * (1.0 - th * th); sD1[e] = 0.0;
    }
    else if (h.x == ${T.NMOS}u || h.x == ${T.PMOS}u) {      // PMOS は (S − G, D − G) のポートで、S → D の向き。a = D なので符号を返す
        let s = select(1.0, -1.0, h.x == ${T.PMOS}u);
        let f = hmos(u, q.x, q.y);
        let r = hmos(sP[t.z], q.x, q.y);
        sI[e] = s * (f.x - r.x); sD0[e] = s * f.y; sD1[e] = -s * r.y;
    }
    else if (h.x == ${T.PIN}u || h.x == ${T.CONTACT}u) { let w = sSw[e]; sI[e] = w.x * (u - w.y); sD0[e] = w.x; sD1[e] = 0.0; }
    else {
        let g = 1.0 / q.x;
        let tg = opTarget(u, sP[t.z], q.y, q.z);
        sI[e] = g * (u - tg.x); sD0[e] = g * (1.0 - tg.y); sD1[e] = -g * tg.z;
    }
}
fn eSrc(s: u32, tick: u32) -> f32 {
    let q = partP[srcTab[s].w];
    let w = q.w * RUN.dt * 1e-9;           // 1 刻みに進む周期の数
    let ph = fract(fract(f32(tick >> 12u) * (w * 4096.0)) + f32(tick & 4095u) * w);
    return q.y + select(0.0, q.z * sin(6.2831853 * ph), RUN.ampOn != 0u);
}
// 部品 p の a → b の電流（確定した電圧で。部品の電荷の合計に使う）
fn current(p: u32) -> f32 {
    let h = partH[p];
    let q = partP[p];
    if (h.y == NONE || h.z == NONE) { return 0.0; }
    let va = sVN[h.y];
    let vb = sVN[h.z];
    if (h.x == ${T.SWITCH}u) { return select(0.0, (va - vb) / q.x, partX[p].z == 1u); }
    if (h.x == ${T.CONTACT}u) { return sSw[partX[p].w].x * (va - vb); }
    if (h.x == ${T.PIN}u) {
        if (partX[p].w != NONE) { let w = sSw[partX[p].w]; return w.x * (va - w.y); }
        if (partX[p].y != NONE) { return (va - sE[partX[p].y]) * bitcast<f32>(srcTab[partX[p].y].z); }
        return 0.0;
    }
    if (h.x == ${T.BJT}u) { let g = sVN[h.w]; return q.z * (diode(q.z * (g - vb), q.x, q.y).x - diode(q.z * (g - va), q.x, q.y).x); }
    if (h.x == ${T.NMOS}u) { let g = sVN[h.w]; return hmos(g - vb, q.x, q.y).x - hmos(g - va, q.x, q.y).x; }
    if (h.x == ${T.PMOS}u) { let g = sVN[h.w]; return hmos(va - g, q.x, q.y).x - hmos(vb - g, q.x, q.y).x; }
    if (h.x == ${T.RESISTOR}u) { return (va - vb) / q.x; }
    if (h.x == ${T.DIODE}u) { return diode(va - vb, q.x, q.y).x; }
    if (h.x == ${T.CAP}u) { return q.x / (RUN.dt * RUN.capK) * ((va - vb) - (sV[h.y] - sV[h.z])); }
    if (h.x == ${T.VSRC}u) { return (va - vb - sE[partX[p].y]) / q.x; }
    let vg = sVN[h.w];
    let vd = sVN[partX[p].x];
    if (h.x == ${T.OPGM}u) { return (va - vb) / q.x - q.z * tanh(clamp(q.y * (vg - vd) / q.z, -15.0, 15.0)); }
    let tg = opTarget(vg - vd, vb - vg, q.y, q.z);
    return (va - (vd + tg.x)) / q.x;
}

// ヤコビアンと残差を組み立てる（1 スレッド = 1 行）
fn assemble(tid: u32) {
    for (var r = tid; r < MP; r += WG) {
        var g = sP[r] - sPL[r];
        for (var j = 0u; j < MP; j++) { sJ[r * JW + j] = 0.0; }
        sJ[r * JW + r] = 1.0;
        for (var e = 0u; e < NE; e++) {
            let k = sK[r * NE + e];
            g += k * sI[e];
            let te = nlTab[2u * e];
            sJ[r * JW + te.y] += k * sD0[e];
            if (te.z != NONE) { sJ[r * JW + te.z] += k * sD1[e]; }
        }
        sJ[r * JW + MP] = g;
    }
}
// ガウス・ジョルダン法。処理した列は書き換えず、それより右の列と、ピボットの行以外の行だけ更新する。pivot はワークグループで同じ値
fn solveJ(tid: u32, pivot: bool) {
    var neg = false;
    for (var col = 0u; col < MP; col++) {
        if (pivot) {
            if (tid == 0u) {
                var pv = col;
                var best = abs(sJ[col * JW + col]);
                for (var r = col + 1u; r < MP; r++) { let a = abs(sJ[r * JW + col]); if (a > best) { best = a; pv = r; } }
                if (pv != col) { neg = !neg; for (var j = col; j <= MP; j++) { let tt = sJ[col * JW + j]; sJ[col * JW + j] = sJ[pv * JW + j]; sJ[pv * JW + j] = tt; } }
            }
            workgroupBarrier();
        }
        let inv = 1.0 / sJ[col * JW + col];
        neg = neg != (inv < 0.0);
        for (var j = col + 1u + tid; j <= MP; j += WG) {
            let cj = sJ[col * JW + j] * inv;
            for (var r = 0u; r < MP; r++) { if (r != col) { sJ[r * JW + j] -= sJ[r * JW + col] * cj; } }
        }
        workgroupBarrier();
    }
    if (tid == 0u) { wNeg = u32(neg); }
}

@compute @workgroup_size(${WG})
fn main(@builtin(local_invocation_index) tid: u32) {
    for (var i = tid; i < N * NX; i += WG) { sM[i] = mat[i]; }
    for (var i = tid; i < N * NE; i += WG) { sZ[i] = mat[OFF_Z + i]; }
    for (var i = tid; i < MP * NE; i += WG) { sK[i] = mat[OFF_K + i]; }
    for (var i = tid; i < N; i += WG) { let c = nodeInfo[i]; sV[i] = select(0.0, q[u32(c.w)] / c.x, c.x > 0.0); }
    ${P.NI ? 'for (var s = tid; s < NS + ND; s += WG) { sE[s] = bitcast<f32>(icState[OFF_E + s]); }' : ''}
    for (var p = tid; p < EP; p += WG) { sAcc[p] = select(acc[p], 0.0, RUN.t0 == 0u); }
    if (tid == 0u) { wIt = select(u32(acc[EP]), 0u, RUN.t0 == 0u); }
    workgroupBarrier();
    let n = RUN.n;
    for (var t = 0u; t < n; t++) {
        let tick = RUN.tick0 + t;
        let scale = scales[t];
        for (var i = tid; i < N; i += WG) { if (isFixed(i)) { sV[i] = nodeInfo[i].y * scale; } }
        for (var s = tid; s < NS; s += WG) { if (srcTab[s].w != NONE) { sE[s] = eSrc(s, tick); } }
        ${P.NI ? `for (var s = tid; s < NS + ND; s += WG) { sEp[s] = sE[s]; }
        workgroupBarrier();
        for (var i = tid; i < NI; i += WG) { icStep(i, t); }
        workgroupBarrier();
        for (var e = tid; e < NE; e += WG) { let x = nlTab[2u * e + 1u]; if (x.w == 1u) { sSw[e] = vec2<f32>(select(0.0, bitcast<f32>(x.z), ((sIcOut[x.x] >> x.y) & 1u) == 1u), 0.0); } }` : ''}
        workgroupBarrier();
        // 1. 線形の予測
        for (var i = tid; i < N; i += WG) {
            var a = 0.0;
            for (var j = 0u; j < N; j++) { a += sM[i * NX + j] * sV[j]; }
            for (var s = 0u; s < NS; s++) { a += sM[i * NX + N + s] * sE[s]; }
            sVL[i] = a;
        }
        workgroupBarrier();
        // 反復の始めの値: 前の 2 刻みのポートの電圧から直線で延ばす（${o.predict ? 'する' : 'しない'}）
        for (var r = tid; r < MP; r += WG) {
            let pt = portTab[r];
            sPL[r] = sVL[pt.x] - sVL[pt.y];
            let cur = sV[pt.x] - sV[pt.y];
            if (t == 0u) { sPo[r] = cur; }
            sP[r] = ${o.predict ? 'cur + clamp(cur - sPo[r], -bitcast<f32>(pt.z), bitcast<f32>(pt.z))' : 'cur'};
            sPo[r] = cur;
        }
        workgroupBarrier();
        // 2. ポートのニュートン法
        var it = 0u;
        loop {
            if (it >= MAXIT) { break; }
            for (var e = tid; e < NE; e += WG) { evalNl(e); }
            if (tid == 0u) { atomicStore(&wStep, 0u); atomicStore(&wBad, 0u); }
            workgroupBarrier();
            // ふだんはピボットを選ばずに解く（ヤコビアン = 1 + K·∂i/∂p。オーバードライブの基板で結果は同じ、1 刻み 25 → 17 µs）。
            // 答えが壊れたら（NaN、無限大）、この反復だけピボットを選んで解き直す
            ${o.sg ? sgSolve(P) : `assemble(tid);
            workgroupBarrier();
            solveJ(tid, ${o.pivot ? 'true' : 'false'});
            for (var r = tid; r < MP; r += WG) { let x = sJ[r * JW + MP] / sJ[r * JW + r]; sX[r] = x; if (!(abs(x) < 1e30)) { atomicMax(&wBad, 1u); } }
            workgroupBarrier();
            if (tid == 0u) { wBadU = atomicLoad(&wBad); }`}
            if (workgroupUniformLoad(&wBadU) != 0u) {
                assemble(tid);
                workgroupBarrier();
                solveJ(tid, true);
                workgroupBarrier();
                for (var r = tid; r < MP; r += WG) { sX[r] = sJ[r * JW + MP] / sJ[r * JW + r]; }
                workgroupBarrier();
            }
            // なかなか収束しないとき: 行列式が負 = 正帰還が勝っている所（スイッチが切り替わる途中）。ニュートン法はそこで逆へ進んで行き来するので、向きを返して、実物が倒れる向きへ進む
            let turn = it >= 16u && wNeg == 1u;
            for (var r = tid; r < MP; r += WG) {
                if (turn) { sX[r] = -sX[r]; }
                let lim = bitcast<f32>(portTab[r].z);
                var x = clamp(sX[r], -lim, lim);
                let u = sP[r];
                let d = nlTab[2u * (portTab[r].w & 0xffffu)].x;
                if (partH[d].x == ${T.DIODE}u) { x = u - junction(u, u - sX[r], partP[d].x, partP[d].y); }
                sP[r] -= x;
                sX[r] = x;
                atomicMax(&wStep, bitcast<u32>(abs(x)));
            }
            workgroupBarrier();
            it++;
            if (tid == 0u) { wDone = select(0u, 1u, bitcast<f32>(atomicLoad(&wStep)) < TOL); }
            if (workgroupUniformLoad(&wDone) != 0u) { break; }
        }
        // 3. 接点の電圧。素子の電流は、最後の反復の始めの値に、最後の修正の分を微分で足す（強い MOSFET は 0.1 mV の差でも電流が大きく変わる）
        for (var e = tid; e < NE; e += WG) {
            let te = nlTab[2u * e];
            var i1 = sI[e] - sD0[e] * sX[te.y];
            if (te.z != NONE) { i1 -= sD1[e] * sX[te.z]; }
            sI[e] = i1;
        }
        if (tid == 0u) { atomicStore(&wBad, 0u); }
        workgroupBarrier();
        ${o.reeval ? 'for (var e = tid; e < NE; e += WG) { evalNl(e); } workgroupBarrier();' : ''}
        for (var i = tid; i < N; i += WG) {
            var v = sVL[i];
            for (var e = 0u; e < NE; e++) { v -= sZ[i * NE + e] * sI[e]; }
            sVN[i] = v;
            if (!(abs(v) < 1e3)) { atomicMax(&wBad, 1u); }      // 収束しないまま壊れた刻みは捨てて、前の電圧を保つ
            let slot = u32(nodeInfo[i].z);
            if (slot > 0u) { acc[EP + 1u + (slot - 1u) * BC + RUN.t0 + t] = v; }
        }
        ${P.NI ? 'for (var j = tid; j < ND; j += WG) { let slot = u32(nodeInfo[N + j].z); if (slot > 0u) { acc[EP + 1u + (slot - 1u) * BC + RUN.t0 + t] = sE[NS + j]; } }' : ''}
        workgroupBarrier();
        for (var p = tid; p < EP; p += WG) { sAcc[p] += select(current(p) * RUN.dt, 0.0, atomicLoad(&wBad) != 0u); }
        if (tid == 0u) { wIt = max(wIt, it); }
        workgroupBarrier();
        for (var i = tid; i < N; i += WG) { sV[i] = select(sVN[i], sV[i], atomicLoad(&wBad) != 0u); }
        workgroupBarrier();
    }
    for (var i = tid; i < N; i += WG) { let c = nodeInfo[i]; if (c.x > 0.0) { q[u32(c.w)] = sV[i] * c.x; } }
    ${P.NI ? 'for (var j = tid; j < ND; j += WG) { let c = nodeInfo[N + j]; q[u32(c.w)] = sE[NS + j] * c.x; } for (var s = tid; s < NS + ND; s += WG) { icState[OFF_E + s] = bitcast<u32>(sE[s]); }' : ''}
    for (var p = tid; p < EP; p += WG) { acc[p] = sAcc[p]; }
    if (tid == 0u) { acc[EP] = f32(wIt); }
}
`;

    // IC の中身（1 スレッド = IC 1 個、1 刻みに 1 回）。表の形は sim/engine.js の flattenIcs と同じで、接点と部品の番号だけ plan が置き換えてある
    const icWgsl = (P, o) => /* wgsl */ `
@group(2) @binding(0) var<storage, read> icDef: array<u32>;
@group(2) @binding(1) var<storage, read_write> icState: array<u32>;
const NI = ${P.NI}u;
const OFF_E = ${P.stateLen}u;             // icState のうしろに、起電力の表をしまう（バッチをまたぐため）
const DT: f32 = ${lit(o.dt)};
var<workgroup> sEp: array<f32, ${Math.max(1, P.NS + P.ND)}>;
var<workgroup> sIcOut: array<u32, ${P.NI}>;
fn P(par: u32, k: u32) -> f32 { return bitcast<f32>(icDef[par + k]); }
${SE.icKindsWgsl(P.ext)}
fn nodeV(c: u32) -> f32 {
    if (c == NONE) { return 0.0; }
    if ((c & ${DRV}u) != 0u) { return sEp[c & 0xffffu]; }
    return sV[c];
}
fn icStep(ic: u32, t: u32) {
    let h = 8u * ic;
    let pins = icDef[h]; let nPins = icDef[h + 1u]; let lutStart = icDef[h + 2u]; let st = icDef[h + 3u]; let par = icDef[h + 4u];
    let first = icState[st] == 0u;
    let refV = nodeV(icDef[h + 5u]);
    let refG = nodeV(icDef[h + 6u]);
    let supply = refV - refG;
    let alive = supply > P(par, 12u);
    let kind = icDef[par + 18u];
    let X = icDef[par + 19u];
    // しきい値: CMOS（2.5 V）は電源の半分、TTL などは決まった電圧
    let cmos = P(par, 2u) > 2.4;
    let vth = select(P(par, 2u), 0.5 * supply, cmos);
    // 不感帯: シュミット（0.4 V 以上）だけ表のとおり。ほかの入力の不感帯は精密版で波を整えるための値なので、ここでは小さくする（RC 発振の周波数が合う）
    let hy = P(par, 3u) * select(1.0, supply / 5.0, cmos) * select(0.2, 1.0, P(par, 3u) > 0.39);
    var inb = icState[st + 3u];
    var an: array<f32, 8>;
    for (var k = 0u; k < 8u; k++) { an[k] = 1e9; }
    for (var p = 0u; p < nPins; p++) {
        let o = pins + 4u * p;
        if (icDef[o + 1u] != 0u) { continue; }
        let b = icDef[o + 2u];
        var bit = 1u;
        if (icDef[o] != NONE) {
            let v = nodeV(icDef[o]) - refG;
            if (b < 8u) { an[b] = v; }
            bit = (inb >> b) & 1u;
            if (first) { bit = u32(v > vth); }
            if (v > vth + hy) { bit = 1u; }
            if (v < vth - hy) { bit = 0u; }
        }
        inb = (inb & ~(1u << b)) | (bit << b);
    }
    var res = vec2<u32>(0u, 0xffffffffu);
    if (kind == 0u) { res.x = icDef[lutStart + inb]; }
    else if (kind == 1u) { res = icLatch(X, lutStart, inb, first); }
    else if (kind == 4u) { res = icOsc(X, P(par, 21u), first); }
    else if (kind == 15u) { res = icSeq(X, icDef[lutStart], inb, first); }
    else if (kind == 16u) {                      // 555: TRIG が CTRL の半分より下 → High、THR が CTRL より上 → Low、/RESET が 0.7 V より下 → Low
        for (var u = 0u; u < icDef[lutStart]; u++) {
            var s = (icState[X] >> u) & 1u;
            let cv = select(an[4u * u + 3u], 0.6667 * supply, an[4u * u + 3u] > 1e8);
            if (an[4u * u + 1u] > cv && an[4u * u + 1u] < 1e8) { s = 0u; }
            if (an[4u * u] < 0.5 * cv) { s = 1u; }
            if (an[4u * u + 2u] < 0.7 || !alive) { s = 0u; }
            icState[X] = (icState[X] & ~(1u << u)) | (s << u);
            res.x |= s << (2u * u);
            res.y &= ~(s << (2u * u + 1u));      // DIS: Low の間だけ引き込む
        }
    }
    else if (kind == 17u) { for (var u = 0u; u < icDef[lutStart]; u++) { if (an[2u * u] > an[2u * u + 1u]) { res.x |= 1u << u; } } }
    else if (kind == 18u) {                      // リレー: コイルの電圧が定格の 70 % で引き、20 % で戻る。bit 0 = 引いている、1 = 戻っている
        let v = abs(an[0] - an[1]) / P(par, 21u);
        var s = icState[X] & 1u;
        if (v > 0.7) { s = 1u; }
        if (v < 0.2) { s = 0u; }
        icState[X] = s;
        res.x = s | ((1u - s) << 1u);
    }
    sIcOut[ic] = select(0u, res.x, alive || kind == 18u);
    if (P(par, 22u) > 0.5) { res.y &= ~res.x; res.x = 0u; }
    var iUp = 0.0;
    var icc = 0.0;
    for (var p = 0u; p < nPins; p++) {
        let o = pins + 4u * p;
        let role = icDef[o + 1u];
        let w = icDef[o + 3u];
        if (role > 1u || w == 0u) { continue; }
        let mode = w >> 28u;
        let k = w & 0x0fffffffu;
        if (role == 0u) { sE[k] = refG + P(par, 9u); continue; }
        let b = icDef[o + 2u] & 0xffu;
        let hi = ((res.x >> b) & 1u) == 1u && alive;
        let en = ((res.y >> b) & 1u) == 1u && alive;
        let E = select(refG + P(par, 7u), refV - P(par, 5u), hi);
        icc += select(P(par, 11u), P(par, 10u), hi);
        if (mode == 2u) {
            let v = sV[icDef[o]];
            if (t > 0u && sSw[k].x > 0.0) { iUp += max(0.0, sSw[k].x * (sSw[k].y - v)); }
            var g = select(P(par, 6u), P(par, 4u), hi);
            if (P(par, 16u) < 0.5 && ((hi && v > E) || (!hi && v < E))) { g = 1e-6; }      // TTL: High は押し出すだけ、Low は引き込むだけ
            sSw[k] = vec2<f32>(select(0.0, g, en), E);
        } else {
            if (mode == 1u) { iUp += max(0.0, (sEp[k] - sV[icDef[o]]) * bitcast<f32>(srcTab[k].z)); }
            sE[k] = select(refG, E, en);
        }
    }
    if (icDef[h + 7u] != NONE) { sE[icDef[h + 7u]] = -(icc * clamp(supply / 5.0, 0.0, 1.0) + iUp); }
    icState[st] = max(1u, icState[st] + 1u);
    icState[st + 3u] = inb;
    icState[st + 4u] = res.x;
    icState[st + 5u] = res.y;
}
`;

    async function createDK(device, f, opt = {}) {
        const dt = opt.dt, batchCap = opt.batchCap ?? 1024;
        const maxIt = opt.maxIt ?? (f.partType.includes(T.BJT) ? 100 : 50), stepTol = opt.stepTol ?? 1e-4, maxStep = opt.maxStep ?? 0.5, maxStepOp = opt.maxStepOp ?? 1e6;      // 収束の幅 1e-4 V（1e-5 と結果は同じで 1 割速い。1e-3 では 48 kHz の刻みで壊れた）
        const probes = opt.probes ?? [];
        const P = plan(f);
        // サブグループ: デバイスが subgroups を持ち（initDevice が頼む）、ポートが 31 本まで。opt.sg = false で切る
        const sg = opt.sg !== false && device.features.has('subgroups') && P.MP > 0 && P.MP < 32;
        const { N, EP, NE, MP, NS, ND, NI } = P;
        // 共有メモリに載るか
        const room = device.limits.maxComputeWorkgroupStorageSize;
        const bytes = Math.max(N * (2 * N + NS + NE), N * (N + NS) + N * NE + MP * NE + MP * (MP + 1) + 3 * N + 2 * (NS + ND) + 5 * MP + 5 * NE + EP + NI + 8) * 4 + 256;
        if (bytes > room) throw new Error(`回路が大きすぎます（接点 ${N}、非線形の素子 ${NE}。要る共有メモリ ${Math.ceil(bytes / 1024)} KB、上限 ${Math.floor(room / 1024)} KB）`);
        if (N === 0) throw new Error('createDK: 接点がありません');
        const S = GPUBufferUsage.STORAGE, DST = GPUBufferUsage.COPY_DST, SRC = GPUBufferUsage.COPY_SRC, U = GPUBufferUsage.UNIFORM;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage, mappedAtCreation: true });
            new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            b.unmap();
            return b;
        };
        const nodeInfo = new Float32Array(4 * (N + ND));
        [...P.order, ...P.driven].forEach((n, i) => { nodeInfo.set([f.nodeC[n], f.nodeFixed[n], probes.indexOf(n) + 1, n], 4 * i); });
        const partH = new Uint32Array(4 * Math.max(1, EP)), partX = new Uint32Array(4 * Math.max(1, EP)), partP = new Float32Array(4 * Math.max(1, EP));
        const packP = (p) => { partP[4 * p] = f.partP0[p]; partP[4 * p + 1] = f.partP1[p]; partP[4 * p + 2] = f.partP2[p]; partP[4 * p + 3] = f.partP3[p]; };
        for (let p = 0; p < EP; p++) {
            const t = f.partType[p], g = t === T.NMOS || t === T.PMOS || t === T.BJT || t === T.OPGM || t === T.OPOUT;
            partH.set([t, P.map[f.partA[p]], P.map[f.partB[p]], g ? P.map[f.partG[p]] : 0], 4 * p);
            partX.set([t === T.OPGM || t === T.OPOUT ? P.map[f.partD[p]] : 0, P.srcOf[p], t === T.SWITCH && f.partP1[p] > 0.5 ? 1 : 0, P.nlOf[p]], 4 * p);
            packP(p);
        }
        const nlTab = new Uint32Array(8 * Math.max(1, NE)), nlF = new Float32Array(nlTab.buffer);
        P.nl.forEach(([p, a, b, x], e) => { nlTab.set([p, a, b, 0, x[0], x[1], 0, x[3]], 8 * e); nlF[8 * e + 6] = x[2]; });
        const portTab = new Uint32Array(4 * Math.max(1, MP)), portLim = new Float32Array(portTab.buffer);
        P.ports.forEach(([a, b, kind, e, slot], r) => { portTab.set([a, b], 4 * r); portLim[4 * r + 2] = kind === 'd' ? maxStep : kind === 'm' ? Math.max(2, 4 * maxStep) : maxStepOp; portTab[4 * r + 3] = e | slot << 16; });
        const srcTab = new Uint32Array(4 * Math.max(1, NS)), srcF = new Float32Array(srcTab.buffer);
        P.src.forEach(([a, b, g, p], s) => { srcTab.set([a, b, 0, p], 4 * s); srcF[4 * s + 2] = g; });
        const matLen = N * (N + NS) + N * NE + MP * NE, NA = f.N;
        const q = new Float32Array(NA);
        if (opt.initV) for (let n = 0; n < NA; n++) q[n] = f.nodeC[n] > 0 ? opt.initV[n] * f.nodeC[n] : 0;
        const accLen = EP + 1 + probes.length * batchCap;
        const B = {
            nodeInfo: buf(nodeInfo, S), partH: buf(partH, S), partX: buf(partX, S | DST), partP: buf(partP, S | DST),
            nlTab: buf(nlTab, S), portTab: buf(portTab, S), srcTab: buf(srcTab, S | DST), mat: buf(new Float32Array(Math.max(4, matLen)), S),
            pre: buf(new Float32Array([dt, 1, 0, 0]), U | DST), run: buf(new Uint32Array(8), U | DST),
            scales: buf(new Float32Array(CHUNK), S | DST), q: buf(q, S | SRC | DST), acc: buf(new Float32Array(accLen), S | SRC),
        };
        if (NI) {
            const st = new Uint32Array(P.stateLen + NS + ND), stF = new Float32Array(st.buffer);
            if (opt.initIc && opt.initIc.length >= P.stateLen) st.set(opt.initIc.subarray(0, P.stateLen));
            P.driven.forEach((n, j) => { stF[P.stateLen + NS + j] = opt.initV?.[n] ?? 0; });
            B.icDef = buf(P.def, S); B.icState = buf(st, S | SRC | DST);
        }
        const [preMod, tickMod] = await Promise.all([compile(device, wgslPre(P), 'dk-pre'), compile(device, wgslTick(P, { dt, batchCap, maxIt, stepTol, pivot: opt.pivot === true, predict: opt.predict === true, reeval: opt.reeval === true, sg }), 'dk-tick')]);
        const ro = 'read-only-storage', C = GPUShaderStage.COMPUTE;
        const l0 = device.createBindGroupLayout({ entries: [...Array(7)].map((_, i) => ({ binding: i, visibility: C, buffer: { type: ro } })).concat([{ binding: 7, visibility: C, buffer: { type: 'storage' } }]) });
        const g0 = device.createBindGroup({ layout: l0, entries: ['nodeInfo', 'partH', 'partX', 'partP', 'nlTab', 'portTab', 'srcTab', 'mat'].map((k, i) => ({ binding: i, resource: { buffer: B[k] } })) });
        const l0r = device.createBindGroupLayout({ entries: [...Array(8)].map((_, i) => ({ binding: i, visibility: C, buffer: { type: ro } })) });
        const g0r = device.createBindGroup({ layout: l0r, entries: ['nodeInfo', 'partH', 'partX', 'partP', 'nlTab', 'portTab', 'srcTab', 'mat'].map((k, i) => ({ binding: i, resource: { buffer: B[k] } })) });
        const lPre = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, buffer: { type: 'uniform' } }] });
        const gPre = device.createBindGroup({ layout: lPre, entries: [{ binding: 0, resource: { buffer: B.pre } }] });
        const lTick = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, buffer: { type: 'uniform' } }, { binding: 1, visibility: C, buffer: { type: ro } },
            { binding: 2, visibility: C, buffer: { type: 'storage' } }, { binding: 3, visibility: C, buffer: { type: 'storage' } }] });
        const gTick = device.createBindGroup({ layout: lTick, entries: ['run', 'scales', 'q', 'acc'].map((k, i) => ({ binding: i, resource: { buffer: B[k] } })) });
        const lIc = NI ? device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, buffer: { type: ro } }, { binding: 1, visibility: C, buffer: { type: 'storage' } }] }) : null;
        const gIc = NI ? device.createBindGroup({ layout: lIc, entries: [{ binding: 0, resource: { buffer: B.icDef } }, { binding: 1, resource: { buffer: B.icState } }] }) : null;
        const prePipe = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [l0, lPre] }), compute: { module: preMod, entryPoint: 'main' } });
        const tickPipe = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: NI ? [l0r, lTick, lIc] : [l0r, lTick] }), compute: { module: tickMod, entryPoint: 'main' } });

        let capK = 1, ampOn = 1, tick = 0, lastScale = 1;
        // 電源の立ち上がり（circuit.riseNs）: create と同じく、刻みの時刻で 0 → 1
        const scaleAt = (k) => f.riseNs > 0 ? Math.min(1, (k * dt) / f.riseNs) : 1;
        function precompute() {
            device.queue.writeBuffer(B.pre, 0, new Float32Array([dt, capK, 0, 0]));
            const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
            pass.setPipeline(prePipe); pass.setBindGroup(0, g0); pass.setBindGroup(1, gPre); pass.dispatchWorkgroups(1); pass.end();
            device.queue.submit([enc.finish()]);
        }
        precompute();
        const runWords = new ArrayBuffer(32), runU = new Uint32Array(runWords), runF = new Float32Array(runWords), scales = new Float32Array(CHUNK);
        const freeReadbacks = [];
        const rbBytes = (NA + accLen) * 4;
        async function runBatch(n, { read = true } = {}) {
            if (n > batchCap) throw new Error(`n = ${n} が batchCap = ${batchCap} を超えています`);
            const t0 = performance.now();
            for (let done = 0; done < n; done += CHUNK) {
                const m = Math.min(CHUNK, n - done);
                for (let k = 0; k < m; k++) scales[k] = scaleAt(tick + done + k);
                runU[0] = m; runU[1] = (tick + done) >>> 0; runU[2] = done; runU[3] = ampOn; runF[4] = capK; runF[5] = dt;
                device.queue.writeBuffer(B.run, 0, runWords);
                device.queue.writeBuffer(B.scales, 0, scales, 0, m);
                const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
                pass.setPipeline(tickPipe); pass.setBindGroup(0, g0r); pass.setBindGroup(1, gTick); if (NI) pass.setBindGroup(2, gIc); pass.dispatchWorkgroups(1); pass.end();
                if (read && done + m >= n) {
                    var rb = freeReadbacks.pop() ?? device.createBuffer({ size: rbBytes, usage: DST | GPUBufferUsage.MAP_READ });
                    enc.copyBufferToBuffer(B.q, 0, rb, 0, NA * 4);
                    enc.copyBufferToBuffer(B.acc, 0, rb, NA * 4, accLen * 4);
                }
                device.queue.submit([enc.finish()]);
            }
            lastScale = scaleAt(tick + n - 1);
            tick += n;
            const out = { ticks: n, tick, scale: lastScale, encodeMs: performance.now() - t0 };
            if (!read) { await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - t0; return out; }
            await rb.mapAsync(GPUMapMode.READ);
            const all = new Float32Array(rb.getMappedRange().slice(0));
            rb.unmap();
            freeReadbacks.push(rb);
            out.q = all.subarray(0, NA);
            out.lineAcc = new Float32Array(0);
            out.partAcc = all.subarray(NA, NA + EP);
            out.iters = all.subarray(NA + EP, NA + EP + 1);
            out.probe = probes.map((_, i) => all.subarray(NA + EP + 1 + i * batchCap, NA + EP + 1 + i * batchCap + n));
            out.ms = performance.now() - t0;
            return out;
        }
        // 部品の定数を、走らせたまま変える（create の setPart と同じ引数）。A が変わるので前計算をやり直す
        function setPart(k, vals) {
            const p = f.partIndex.indexOf(k);
            if (p < 0) return false;
            [f.partP0[p], f.partP1[p], f.partP2[p], f.partP3[p]] = [vals[0] ?? f.partP0[p], vals[1] ?? f.partP1[p], vals[2] ?? f.partP2[p], vals[3] ?? f.partP3[p]];
            packP(p);
            device.queue.writeBuffer(B.partP, p * 16, partP, p * 4, 4);
            const s = P.srcOf[p];
            if (f.partType[p] === T.VSRC) { srcF[4 * s + 2] = 1 / f.partP0[p]; device.queue.writeBuffer(B.srcTab, 16 * s, srcTab, 4 * s, 4); }
            precompute();
            return true;
        }
        // 直流の動作点から始める（create の settle と同じ: コンデンサの刻みを k 倍に見せ、発生器の交流を止めて回す）
        // k の既定 = コンデンサの見かけの刻みが 1 ms になる倍率（48 kHz の刻みで 500 倍 = 10 ms にすると、ニュートン法が壊れた）
        async function settle(ticks = 1000, k = Math.max(1, 1e6 / dt)) {
            if (!f.partType.some(t => t === T.CAP)) return 0;
            capK = k; ampOn = 0; precompute();
            for (let done = 0; done < ticks; done += CHUNK) await runBatch(Math.min(CHUNK, ticks - done, batchCap), { read: false });
            capK = 1; ampOn = 1; precompute();
            return ticks;
        }
        // スイッチ: つながり方が変わったときだけ、行列を作り直す
        const sws = [];
        for (let p = 0; p < EP; p++) if (f.partType[p] === T.SWITCH) sws.push(p);
        function setAllInputs(fn) {
            let hit = false;
            for (const p of sws) {
                const on = !!fn(f.partG[p]) !== f.partP1[p] > 0.5 ? 1 : 0;
                if (partX[4 * p + 2] === on) continue;
                partX[4 * p + 2] = on; hit = true;
                device.queue.writeBuffer(B.partX, 16 * p, partX, 4 * p, 4);
            }
            if (hit) precompute();
        }
        const pressed = new Set();
        const setInput = (i, on) => { if (on) pressed.add(i); else pressed.delete(i); setAllInputs((k) => pressed.has(k)); };
        async function readIcState() {
            if (!NI) return null;
            const len = P.stateLen * 4, rb = device.createBuffer({ size: len, usage: DST | GPUBufferUsage.MAP_READ }), enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(B.icState, 0, rb, 0, len);
            device.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ);
            const out = new Uint32Array(rb.getMappedRange().slice(0));
            rb.destroy();
            return out;
        }
        const voltage = (out, n) => f.nodeC[n] > 0 ? out.q[n] / f.nodeC[n] : f.nodeFixed[n] * out.scale;
        const destroy = () => { Object.values(B).forEach(b => b.destroy()); freeReadbacks.forEach(b => b.destroy()); };
        return { kind: 'dk', N, EL: 0, EP, NC: 1, NE, MP, NS, sg, dt, batchCap, K: MP, vramBytes: Object.values(B).reduce((s, b) => s + b.size, 0),
            get tick() { return tick; }, runBatch, setPart, settle, voltage, destroy,
            setInput, setAllInputs, readIcState, icExt: P.ext };
    }

    SE.createDK = createDK;
    SE.planDK = plan;
})(typeof window !== 'undefined' ? window : globalThis);

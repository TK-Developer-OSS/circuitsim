// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 集中定数のエンジン。アナログの基板と、個別部品（トランジスタ、555、リレー、4000 / 74 のロジック）の基板用。
//   const e = await SimEngine.createDK(device, SimEngine.flatten(circuit), { dt, batchCap, probes, stepTol, maxStep, initV });
// 画面からの使い方は SimEngine.create と同じ（runBatch、voltage、setPart、settle、destroy）。名前の DK は、2026-12-26 まで使っていた解き方（DK 法）の名残り。
//
// 考え方: 後退オイラーで離散化した接点の式を、ニュートン法で解く。1 反復ごとに、つながっている所だけの表（疎行列）を、前もって決めた順番で消去する（下の「疎行列の版」）。
//   どの大きさの回路も同じ 1 本の方法で解き、手間は規模にほぼ比例する。速さ（RTX 3060 Ti、1 刻み）: 点滅回路 1 組 9 µs、32 組（接点 194）約 25 µs。
//   前の DK 法は、小さい回路は速かったが、非線形の素子が 31 個を超えると 15 倍遅くなり、接点 45 前後で 32 KB の共有メモリに入らず開けなかった。
//
// 使える素子: 抵抗、ダイオード、コンデンサ、電圧源、オペアンプ、トランジスタ、MOSFET、スイッチ、接点（リレー、アナログスイッチ）、IC の端子。配線素子のある回路は止まる。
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
    const head = (P, WG) => /* wgsl */ `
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
@group(0) @binding(7) var<storage, read> mat: array<vec4<f32>>;          // 係数（symbolic の cf）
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

    // ==== 疎行列の版 ====
    // 刻みごとに、接点の電圧 v を未知数にしたニュートン法を回す（素子を今の電圧での直線に置き換えて A·v = b を解き、素子の電圧を動かす。SPICE と同じ形）。
    // A は、部品でつながった接点の組だけに値がある。その組だけを、前もって決めた順番で消去する。順番は、互いにつながっていない接点を同じ段にまとめて決める
    // （段の中は並列。長くつながった回路でも段の数は対数で済む）。手間と表の大きさは、回路の規模にほぼ比例する。大きさによる解き方の切り替えは無い。
    // 対角の値は持たず、「行の和」s（= 一定の接点への通りやすさ + 浮遊容量）から  a_ii = s_i − Σ a_ij  で作る（GTH 法）。
    //   0.1 mΩ の電源と 1 MΩ の抵抗が同じ行にあっても、引き算で桁が消えない。
    function symbolic(P, f) {
        const { N, EP } = P, nm = (n) => P.map[n], fixed = P.order.map((n) => !(f.nodeC[n] > 0)), volt = P.order.map((n) => f.nodeFixed[n]), ZERO = N + P.NS;
        // ---- 線形の部分: cond(行 n, 重み w, p, m, g) = 接点 n から w·g·(v_p − v_m) が流れ出す。rhs(行, a, b, 係数) = 右辺に 係数·(x_a − x_b)。x = (接点の電圧、起電力、0)
        function linear(dt, capK, swOn, cond, rhs) {
            const res = (a, b, g) => { cond(a, 1, a, b, g); cond(b, -1, a, b, g); };
            for (let i = 0; i < N; i++) if (!fixed[i]) { const c = f.nodeC[P.order[i]] / dt; cond(i, 1, i, -1, c); rhs(i, i, ZERO, c); }
            for (let p = 0; p < EP; p++) {
                const t = f.partType[p], a = nm(f.partA[p]), b = nm(f.partB[p]), r = f.partP0[p];
                if (t === T.RESISTOR || t === T.OPGM) res(a, b, 1 / r);
                else if (t === T.SWITCH) res(a, b, swOn(p) ? 1 / r : 0);
                else if (t === T.CAP) { const g = r / (dt * capK); res(a, b, g); rhs(a, a, b, g); rhs(b, a, b, -g); }
                else if (t === T.OPOUT) { const x = nm(f.partG[p]); cond(a, 1, a, x, 1 / r); cond(b, -1, a, x, 1 / r); }
            }
            P.src.forEach(([a, b, g0, p], s) => {
                if (b === NONE) { rhs(a, N + s, ZERO, 1); return; }
                const g = p === NONE ? g0 : 1 / f.partP0[p];
                res(a, b, g); rhs(a, N + s, ZERO, g); rhs(b, N + s, ZERO, -g);
            });
        }
        // ---- 非線形の素子 e: 接点 n から w·i が流れ出す（[n, w] の並び）、ポート [+, −]
        const outOf = P.nl.map(([p, p0, , x]) => {
            const t = f.partType[p], one = t === T.PIN, a = one ? P.ports[p0][0] : nm(f.partA[p]), b = one ? P.ports[p0][1] : nm(f.partB[p]);
            const w = new Map([[a, 1]]), add = (n, v) => w.set(n, (w.get(n) ?? 0) + v);
            add(b, -1);
            if (x[0] !== NONE && x[3] === 0) { add(x[0], x[2]); add(x[1], -x[2]); }
            return [...w].filter(([n, v]) => !fixed[n] && v !== 0);
        });
        const portsOf = P.nl.map(([, p0, p1]) => (p1 === NONE ? [p0] : [p0, p1]).map((r) => P.ports[r]));
        // ---- どの組に値があるか
        const adj = Array.from({ length: N }, () => new Set()), link = (a, b) => { if (a !== b && a >= 0 && b >= 0 && !fixed[a] && !fixed[b]) { adj[a].add(b); adj[b].add(a); } };
        linear(1, 1, () => true, (n, w, p, m) => { if (!fixed[n]) { link(n, p); link(n, m); } }, () => {});
        P.nl.forEach((_, e) => { for (const [n] of outOf[e]) for (const [a, b] of portsOf[e]) { link(n, a); link(n, b); } });
        // ---- 消去の順番: つながりの少ない接点から、互いにつながっていないものをまとめて選ぶ。wide = 1 回に選ぶ範囲。
        // 広いほど段が減り、狭いほど手間が減る。何通りか作って、段の数と手間から見積もった時間がいちばん短いものを使う
        function ordering(wide) {
            const link = adj.map((x) => new Set(x)), seqOf = new Int32Array(N).fill(-1), seq = [], upper = [], left = new Set();
            for (let i = 0; i < N; i++) if (!fixed[i]) left.add(i);
            while (left.size) {
                const list = [...left].sort((a, b) => link[a].size - link[b].size || a - b), top = Math.max(link[list[0]].size + 1, wide), busy = new Set(), take = [];
                for (const n of list) { if (link[n].size > top) break; if (busy.has(n)) continue; take.push(n); for (const m of link[n]) busy.add(m); }
                for (const n of take) {
                    seqOf[n] = seq.length; seq.push(n); left.delete(n);
                    const near = [...link[n]]; upper.push(near);
                    for (const a of near) { link[a].delete(n); for (const b of near) if (a !== b) link[a].add(b); }
                }
            }
            for (let k = 0; k < seq.length; k++) upper[k] = upper[k].map((m) => seqOf[m]).sort((a, b) => a - b);
            const depth = new Int32Array(seq.length); let ops = 0, deep = 0;
            upper.forEach((u, k) => { ops += u.length * (u.length + 2); deep = Math.max(deep, depth[k] + 1); for (const j of u) depth[j] = Math.max(depth[j], depth[k] + 1); });
            return { seqOf, seq, upper, time: 3 * deep + ops / 100 };
        }
        const { seqOf, seq, upper } = [0, 3, 4, 5, 6, 8].map(ordering).reduce((a, b) => (b.time < a.time ? b : a));
        const n = seq.length, lower = Array.from({ length: n }, () => []);
        for (let k = 0; k < n; k++) for (const j of upper[k]) lower[j].push(k);
        // ---- 値の置き場所: 行ごとに [下の列 …, 上の列 …, 行の和 s, 右辺 r, 1 / 対角]。先頭の 2 つは定数 1 と −1
        let nSlot = 2; const at = [], low0 = [], up0 = [];
        for (let i = 0; i < n; i++) { const m = new Map(); low0[i] = nSlot; for (const k of lower[i]) m.set(k, nSlot++); up0[i] = nSlot; for (const k of upper[i]) m.set(k, nSlot++); at.push(m); nSlot += 3; }
        const S = (i) => up0[i] + upper[i].length, R = (i) => S(i) + 1, D = (i) => S(i) + 2;
        // ---- 右辺の線形の項と、非線形の項
        const rhsAt = Array.from({ length: n }, () => []), rhsList = [], gather = new Map(), put2 = (slot, src, v) => { if (!gather.has(slot)) gather.set(slot, []); gather.get(slot).push([src, v]); };
        const linRhs = (row, a, b) => { if (fixed[row]) return; const x = { a, b }; rhsAt[seqOf[row]].push(x); rhsList.push(x); };
        linear(1, 1, () => true, (r, w, p, m) => { for (const q of [p, m]) if (q >= 0 && fixed[q]) linRhs(r, q, ZERO); }, (r, a, b) => linRhs(r, a, b));
        P.nl.forEach((_, e) => {
            for (const [nd, w] of outOf[e]) {
                const i = seqOf[nd], sum = new Map(), add = (key, v) => sum.set(key, (sum.get(key) ?? 0) + v);
                portsOf[e].forEach(([a, b], q) => { for (const [m, sg] of [[a, 1], [b, -1]]) if (!fixed[m]) { if (m !== nd) add(`${at[i].get(seqOf[m])},${q}`, w * sg); add(`${S(i)},${q}`, w * sg); } });
                for (const [key, v] of sum) if (v !== 0) { const [slot, q] = key.split(','); put2(+slot, +q * P.NE + e, v); }
                put2(R(i), 2 * P.NE + e, w);
            }
        });
        // ---- 消去の段取り。値 1 個の更新 = 仕事 1 つ:  値 −= Σ 左 × 上 ÷ 対角。先の値がそろった段で行い、1 段で足す項は FAN 個まで。
        // 多ければ部分和に分けて、次の段で足す（電源の線のように相手の多い接点でも、段が少し増えるだけで済む）
        const FAN = 4, phases = [], ready = new Int32Array(n), doneAt = new Map(), at2 = (p) => (phases[p] ??= []);
        let nOps = 0, nWork = nSlot;
        function update(target, terms) {                 // terms = [段, 左, 上, 対角]。返すのは、値が決まる段（その段から読める）
            let last = 0; const pool = terms.slice();
            while (pool.length) {
                const p = pool.reduce((m, t) => Math.min(m, t[0]), Infinity), now = []; for (let q = pool.length - 1; q >= 0; q--) if (pool[q][0] === p) now.push(...pool.splice(q, 1));
                nOps += now.length;
                at2(p).push({ kind: 0, target, terms: now.splice(0, FAN) });
                while (now.length) { const part = nWork++; at2(p).push({ kind: 1, target: part, terms: now.splice(0, FAN) }); pool.push([p + 1, part, 1, 0]); }
                last = p + 1;
            }
            doneAt.set(target, last); return last;
        }
        for (let i = 0; i < n; i++) {
            const mine = new Map([...at[i].entries()].map(([j, sl]) => [j, { sl, terms: [] }])), sT = [], rT = [];
            for (const k of lower[i]) {                  // k は小さい順: 左の値 a_ik は、ここまでの項で決まっている
                const m = mine.get(k), l = m.sl, p = Math.max(ready[k], update(l, m.terms));
                for (const j of upper[k]) if (j !== i) mine.get(j).terms.push([p, l, at[k].get(j), D(k)]);
                sT.push([p, l, S(k), D(k)]); rT.push([Math.max(p, doneAt.get(R(k))), l, R(k), D(k)]);
            }
            let p = 0; for (const j of upper[i]) p = Math.max(p, update(mine.get(j).sl, mine.get(j).terms));
            p = Math.max(p, update(S(i), sT)); update(R(i), rT);
            at2(p).push({ kind: 2, target: D(i), a: up0[i], b: S(i) }); ready[i] = p + 1;
        }
        const nUp = Math.max(phases.length, ...doneAt.values(), 0);
        for (let p = 0; p < nUp; p++) at2(p);
        const down = new Int32Array(n);
        for (let i = n - 1; i >= 0; i--) down[i] = upper[i].reduce((m, j) => Math.max(m, down[j] + 1), 0);
        const nDown = n ? Math.max(...down) + 1 : 0;
        // ---- 表（どれも手間の多い順に並べ、スレッドへ順に配る）
        const op = [], term = [], upAt = [], rhsT = [], rhsH = [], asm = [], nlT = [], flat = [0, 1], back = [], dCol = [], dnAt = [], bits = (x) => new Uint32Array(Float32Array.of(x).buffer)[0];
        for (const list of phases) {
            const from = op.length / 4;
            for (const o of list.sort((a, b) => (b.terms?.length ?? 2) - (a.terms?.length ?? 2) || a.kind - b.kind)) {
                if (o.kind === 2) { op.push(o.target, o.a, o.b, 2); continue; }
                op.push(o.target, term.length / 2, term.length / 2 + o.terms.length, o.kind);
                for (const [, l, u, d] of o.terms) term.push((l | (u & 0x7ff) << 21) >>> 0, (d | (u >>> 11) << 21) >>> 0);
            }
            upAt.push(from, op.length / 4);
        }
        for (const [i, list] of rhsAt.map((l, i) => [i, l]).sort((a, b) => b[1].length - a[1].length)) { rhsH.push(R(i), rhsT.length, rhsT.length + list.length, 0); for (const x of list) { x.k = rhsT.length; rhsT.push((x.a << 16 | x.b) >>> 0); } }
        for (const [sl, list] of [...gather].sort((a, b) => b[1].length - a[1].length)) { asm.push(sl, nlT.length / 2, nlT.length / 2 + list.length, 0); for (const [src, v] of list) nlT.push(src, bits(v)); }
        for (let i = 0; i < n; i++) for (let sl = low0[i]; sl <= R(i); sl++) if (!gather.has(sl)) flat.push(sl);
        for (let l = 0; l < nDown; l++) {
            const from = back.length / 4;
            for (const i of [...down.keys()].filter((i) => down[i] === l).sort((a, b) => upper[b].length - upper[a].length)) { back.push(seq[i], up0[i], upper[i].length, dCol.length); for (const j of upper[i]) dCol.push(seq[j]); }
            dnAt.push(from, back.length / 4);
        }
        const tab = [], off = {}, put = (k, a) => { while (tab.length & 3) tab.push(0); off[k] = tab.length; for (const v of a) tab.push(v); };
        put('UPAT', upAt); put('DNAT', dnAt); put('OP', op); put('TERM', term); put('ASM', asm); put('NLT', nlT); put('FLAT', flat); put('RHSH', rhsH); put('RHST', rhsT); put('BACK', back); put('DCOL', dCol);
        for (let i = 0; i < back.length; i += 4) tab[off.BACK + i + 3] += off.DCOL;
        put('END', [0]); while (tab.length & 3) tab.push(0);
        // ---- 係数: [線形の値（nSlot）, 右辺の係数]。つまみやスイッチが変わったら、ここだけ作り直す
        const OFF_R = nSlot, cf = new Float32Array(Math.max(4, OFF_R + rhsT.length)), acc = new Float64Array(nSlot);
        function coefs(dt, capK, swOn) {
            acc.fill(0); acc[0] = 1; acc[1] = -1; let k = 0; const rc = (v) => { cf[OFF_R + rhsList[k++].k] = v; };
            linear(dt, capK, swOn, (r, w, p, m, g) => {
                if (fixed[r]) return;
                const i = seqOf[r];
                for (const [q, sg] of [[p, 1], [m, -1]]) if (q >= 0 && !fixed[q]) { if (q !== r) acc[at[i].get(seqOf[q])] += sg * w * g; acc[S(i)] += sg * w * g; }
                for (const [q, sg] of [[p, 1], [m, -1]]) if (q >= 0 && fixed[q]) rc(-sg * w * g);
            }, (r, a, b, c) => { if (!fixed[r]) rc(c); });
            for (let sl = 0; sl < nSlot; sl++) cf[sl] = acc[sl];
        }
        return { n, tab: Uint32Array.from(tab), off, cf, coefs, nSlot, nWork, nUp, nDown, OFF_R, ZERO, ops: nOps, nAsm: asm.length / 4, nFlat: flat.length, nRhs: rhsH.length / 4 };
    }

    // 配列 name の添字を、big の at 番目からの添字に書き換える
    function shift(code, name, at) {
        const re = new RegExp(`\\b${name}\\[`, 'g'); let out = '', i = 0;
        for (let m; (re.lastIndex = i, m = re.exec(code));) {
            let j = re.lastIndex, d = 1;
            for (; d; j++) d += code[j] === '[' ? 1 : code[j] === ']' ? -1 : 0;
            out += code.slice(i, m.index) + `big[${at}u + (${shift(code.slice(re.lastIndex, j - 1), name, at)})]`; i = j;
        }
        return out + code.slice(i);
    }
    const wgslTick = (P, Y, o) => {
        const PLAIN = 14;
        const WG = o.wg, cols = P.nl.some(([p]) => p !== undefined && o.gated.has(o.type[p]));
        // 共有メモリに置く順（よく使うものから）。入りきらないものは、同じ添字のまま GPU の大きいメモリに置く
        const arrays = [['sW', Y.nWork], ['sVN', P.N], ['sC', 3 * P.NE], ['sP', P.MP], ['sL', Y.nSlot], ['sVI', P.N], ['sX', P.MP], ['sPF', P.MP], ['sV', P.N]].map(([k, n]) => [k, Math.max(1, n)]);
        let room = o.room - 256 - 4 * (2 * (P.NS + P.ND) + 2 * P.NE * (cols ? 1 : 0) + P.NI + 16), big = 0, decl = ''; const moved = [];
        for (const [k, n] of arrays) if (4 * n <= room) { room -= 4 * n; decl += `var<workgroup> ${k}: array<f32, ${n}>;\n`; } else { moved.push([k, big]); big += n; }
        if (room < 0) throw new Error('回路が大きすぎます（電源と IC の出力の数が、共有メモリに入りません）');
        let code = head(P, WG) + /* wgsl */ `
struct Run { n: u32, tick0: u32, t0: u32, ampOn: u32, capK: f32, dt: f32, a: f32, b: f32 }
@group(1) @binding(0) var<uniform> RUN: Run;
@group(1) @binding(1) var<storage, read> scales: array<f32>;
@group(1) @binding(2) var<storage, read_write> q: array<f32>;
@group(1) @binding(3) var<storage, read_write> acc: array<f32>;     // [0, EP): 部品の電荷の合計、EP: 反復の最大、EP + 1 から: プローブ（番号 × batchCap + 刻み）
@group(1) @binding(4) var<storage, read> tab: array<vec4<u32>>;
@group(1) @binding(5) var<storage, read_write> big: array<f32>;
const BC = ${o.batchCap}u;
const MAXIT = ${o.maxIt}u;
const TOL: f32 = ${lit(o.stepTol)};
${Object.entries(Y.off).map(([k, v]) => `const T_${k} = ${v}u;`).join('\n')}
${decl}
var<workgroup> sE: array<f32, ${Math.max(1, P.NS + P.ND)}>;
var<workgroup> sSw: array<vec2<f32>, ${cols ? Math.max(1, P.NE) : 1}>;     // IC の足と接点の素子: (強さ, 相手の電圧)
var<workgroup> wStep: atomic<u32>;
var<workgroup> wBad: atomic<u32>;
var<workgroup> wNegs: atomic<u32>;
var<workgroup> wBig: atomic<u32>;
var<workgroup> wDone: u32;
var<workgroup> wIt: u32;
${P.NI ? icWgsl(P, o) : ''}
// 素子 e の、今の電圧での直線（電流 = 微分 × 電圧 + 残り）。sC = [ポート 0 の微分 …, ポート 1 の微分 …, −残り …]
fn evalNl(e: u32) {
    let t = nlTab[2u * e];
    let h = partH[t.x];
    let q = partP[t.x];
    let u = sP[t.y];
    var i = 0.0; var d0 = 0.0; var d1 = 0.0; var u1 = 0.0;
    if (t.z != NONE) { u1 = sP[t.z]; }
    if (h.x == ${T.DIODE}u) { let c = diode(u, q.x, q.y); i = c.x; d0 = c.y; }
    else if (h.x == ${T.OPGM}u) { let th = tanh(clamp(q.y * u / q.z, -15.0, 15.0)); i = -q.z * th; d0 = -q.y * (1.0 - th * th); }
    else if (h.x == ${T.NMOS}u || h.x == ${T.PMOS}u) {      // PMOS は (S − G, D − G) のポートで、S → D の向き。a = D なので符号を返す
        let s = select(1.0, -1.0, h.x == ${T.PMOS}u);
        let f = hmos(u, q.x, q.y);
        let r = hmos(u1, q.x, q.y);
        i = s * (f.x - r.x); d0 = s * f.y; d1 = -s * r.y;
    }
    else if (h.x == ${T.PIN}u || h.x == ${T.CONTACT}u) { let w = sSw[${cols ? 'e' : '0'}]; i = w.x * (u - w.y); d0 = w.x; }
    else {
        let g = 1.0 / q.x;
        let tg = opTarget(u, u1, q.y, q.z);
        i = g * (u - tg.x); d0 = g * (1.0 - tg.y); d1 = -g * tg.z;
    }
    var rest = i - d0 * (u - sPF[t.y]);
    if (t.z != NONE) { rest -= d1 * (u1 - sPF[t.z]); }
    sC[e] = d0; sC[NE + e] = d1; sC[2u * NE + e] = -rest;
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
    if (h.x == ${T.CONTACT}u) { return sSw[${cols ? 'partX[p].w' : '0'}].x * (va - vb); }
    if (h.x == ${T.PIN}u) {
        if (partX[p].w != NONE) { let w = sSw[${cols ? 'partX[p].w' : '0'}]; return w.x * (va - w.y); }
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
fn cof(i: u32) -> f32 { return mat[i >> 2u][i & 3u]; }
fn tv(i: u32) -> vec4<u32> { return tab[i]; }
fn tb(i: u32) -> u32 { return tv(i >> 2u)[i & 3u]; }
fn xAt(i: u32) -> f32 {                    // 右辺の材料: 接点の電圧（刻みの始め）、起電力、0
    if (i < N) { return sV[i]; }
    if (i < NX) { return sE[i - N]; }
    return 0.0;
}
// 仕事 1 つ: 値 −= Σ 左 × 上 ÷ 対角（kind 1 は 0 から = 部分和）。kind 2 = 対角を作って、逆数にする
fn runOp(k: u32) {
    let o = tv((T_OP >> 2u) + k);
    if (o.w == 2u) {
        var d = sW[o.z];
        for (var c = o.y; c < o.z; c++) { d -= sW[c]; }
        if (d < 0.0) { atomicAdd(&wNegs, 1u); }
        if (abs(d) < 1e-20) { d = 1e-20; }
        sW[o.x] = 1.0 / d;
        return;
    }
    var a = 0.0;
    if (o.w == 0u) { a = sW[o.x]; }
    for (var j = o.y; j < o.z; j++) {
        let v = tv((T_TERM >> 2u) + (j >> 1u));
        let x = select(v.xy, v.zw, (j & 1u) == 1u);
        a -= sW[x.x & 0x1fffffu] * sW[(x.x >> 21u) | ((x.y >> 21u) << 11u)] * sW[x.y & 0x1fffffu];
    }
    sW[o.x] = a;
}
fn nlTerm(j: u32) -> vec2<u32> { let v = tv((T_NLT >> 2u) + (j >> 1u)); return select(v.xy, v.zw, (j & 1u) == 1u); }
// 組み立てて、解く
fn solve(tid: u32, damp: f32) {
    for (var i = tid; i < ${Y.nAsm}u; i += WG) {
        let g = tv((T_ASM >> 2u) + i);
        var a = sL[g.x];
        for (var j = g.y; j < g.z; j++) { let x = nlTerm(j); a += bitcast<f32>(x.y) * sC[x.x]; }
        sW[g.x] = a;
    }
    for (var i = tid; i < ${Y.nFlat}u; i += WG) { let j = tb(T_FLAT + i); sW[j] = sL[j]; }
    BARRIER
    if (damp > 0.0) {                          // 仮のコンデンサ: 前の反復の電圧へ引き止める
        for (var i = tid; i < ${Y.n}u; i += WG) { let h = tv((T_BACK >> 2u) + i); let r = h.y + h.z; sW[r] += damp; sW[r + 1u] += damp * sVI[h.x]; }
        BARRIER
    }
    for (var l = 0u; l < ${Y.nUp}u; l++) {
        let e = tb(T_UPAT + 2u * l + 1u);
        for (var k = tb(T_UPAT + 2u * l) + tid; k < e; k += WG) { runOp(k); }
        BARRIER
    }
    for (var l = 0u; l < ${Y.nDown}u; l++) {
        let e = tb(T_DNAT + 2u * l + 1u);
        for (var k = tb(T_DNAT + 2u * l) + tid; k < e; k += WG) {
            let h = tv((T_BACK >> 2u) + k);        // (接点, 上の列の先頭, その数, 相手の接点の表)
            let sS = h.y + h.z;
            var v = sW[sS + 1u];
            for (var c = 0u; c < h.z; c++) { v -= sW[h.y + c] * sVN[tb(h.w + c)]; }
            sVN[h.x] = v * sW[sS + 2u];
        }
        BARRIER
    }
}

@compute @workgroup_size(${WG})
fn main(@builtin(local_invocation_index) tid: u32) {
    for (var i = tid; i < N; i += WG) { let c = nodeInfo[i]; if (c.x > 0.0) { sV[i] = q[u32(c.w)] / c.x; } else { sV[i] = 0.0; } }
    ${P.NI ? 'for (var s = tid; s < NS + ND; s += WG) { sE[s] = bitcast<f32>(icState[OFF_E + s]); }' : ''}
    if (RUN.t0 == 0u) { for (var p = tid; p < EP; p += WG) { acc[p] = 0.0; } }
    if (tid == 0u) { wIt = select(u32(acc[EP]), 0u, RUN.t0 == 0u); }
    for (var i = tid; i < ${Y.nSlot}u; i += WG) { sL[i] = cof(i); }
    BARRIER
    let n = RUN.n;
    for (var t = 0u; t < n; t++) {
        let tick = RUN.tick0 + t;
        let scale = scales[t];
        for (var i = tid; i < N; i += WG) { if (isFixed(i)) { let v = nodeInfo[i].y * scale; sV[i] = v; sVN[i] = v; } }
        for (var s = tid; s < NS; s += WG) { if (srcTab[s].w != NONE) { sE[s] = eSrc(s, tick); } }
        ${P.NI ? `for (var s = tid; s < NS + ND; s += WG) { sEp[s] = sE[s]; }
        BARRIER
        for (var i = tid; i < NI; i += WG) { icStep(i, t); }
        BARRIER
        ${cols ? 'for (var e = tid; e < NE; e += WG) { let x = nlTab[2u * e + 1u]; if (x.w == 1u) { sSw[e] = vec2<f32>(select(0.0, bitcast<f32>(x.z), ((sIcOut[x.x] >> x.y) & 1u) == 1u), 0.0); } }' : ''}` : ''}
        BARRIER
        // 1. 刻みの間は変わらないもの: 右辺の線形の項、ポートの始めの値と、一定の接点の分
        for (var k = tid; k < ${Y.nRhs}u; k += WG) {
            let h = tv((T_RHSH >> 2u) + k);
            var a = 0.0;
            for (var j = h.y; j < h.z; j++) { let x = tb(T_RHST + j); a += cof(${Y.OFF_R}u + j) * (xAt(x >> 16u) - xAt(x & 0xffffu)); }
            sL[h.x] = a;
        }
        for (var r = tid; r < MP; r += WG) {
            let pt = portTab[r];
            let va = sV[pt.x]; let vb = sV[pt.y];
            sP[r] = va - vb;
            sPF[r] = select(0.0, va, isFixed(pt.x)) - select(0.0, vb, isFixed(pt.y));
        }
        BARRIER
        // 2. ニュートン法。${PLAIN} 回で収束しなければ、刻みの始めへ戻り、全部の接点に仮のコンデンサ lam を付けて進む（1 反復 = 仮の時間の 1 刻み）。
        // 正帰還で倒れる途中の回路（マルチバイブレーター、シュミット）も、実物が倒れる向きへ進み、落ち着いた所で止まる。
        //   行列式が負 = コンデンサが足りず、逆へ進む所。または 1 回の動きが大きすぎる → その 1 歩を取り消して、コンデンサを増やす。動きが小さい → 減らす
        // 最後は仮のコンデンサなしで収束を確かめる。回数が尽きたら、進んだ所までを答えにする（次の刻みが、続きから倒れていく）
        var it = 0u;
        var lam = 0.0;
        var tail = 0u;
        loop {
            if (it >= MAXIT) { break; }
            if (it == ${PLAIN}u) {
                lam = 1000.0;
                for (var i = tid; i < N; i += WG) { sVI[i] = sV[i]; }
                for (var r = tid; r < MP; r += WG) { sP[r] = sV[portTab[r].x] - sV[portTab[r].y]; }
                BARRIER
            }
            for (var e = tid; e < NE; e += WG) { evalNl(e); }
            if (tid == 0u) { atomicStore(&wStep, 0u); atomicStore(&wNegs, 0u); atomicStore(&wBig, 0u); }
            BARRIER
            solve(tid, lam);
            it++;
            let soft = lam > 0.0;
            if (soft) {
                for (var r = tid; r < MP; r += WG) { let pt = portTab[r]; atomicMax(&wBig, bitcast<u32>(abs(sVN[pt.x] - sVN[pt.y] - sVI[pt.x] + sVI[pt.y]))); }
                BARRIER
                if (tid == 0u) {
                    let m = bitcast<f32>(atomicLoad(&wBig));
                    wDone = select(select(0u, 2u, m < 0.3), 1u, (atomicLoad(&wNegs) & 1u) == 1u || !(m <= 1.5));
                }
                let next = workgroupUniformLoad(&wDone);
                if (next == 1u) { lam *= 3.0; continue; }
                if (next == 2u) { lam *= 0.2; }
                if (lam < 1e-4) { lam = 0.0; }
                for (var i = tid; i < N; i += WG) { sVI[i] = sVN[i]; }
            }
            for (var r = tid; r < MP; r += WG) {
                let pt = portTab[r];
                let u = sP[r];
                let full = u - (sVN[pt.x] - sVN[pt.y]);
                let lim = bitcast<f32>(pt.z);
                var x = clamp(full, -lim, lim);
                let d = nlTab[2u * (pt.w & 0xffffu)].x;
                if (partH[d].x == ${T.DIODE}u) { x = u - junction(u, u - full, partP[d].x, partP[d].y); }
                sP[r] = u - x;
                atomicMax(&wStep, bitcast<u32>(abs(x) / (1.0 + 10.0 * abs(u))));      // 収束の幅 = 0.1 mV + 電圧の 0.1 %（SPICE と同じ考え）
            }
            BARRIER
            if (soft) { continue; }
            if (tid == 0u) { wDone = select(0u, 1u, bitcast<f32>(atomicLoad(&wStep)) < TOL); }
            if (workgroupUniformLoad(&wDone) != 0u) { break; }
            // 仮のコンデンサを外して 10 回たっても幅に入らないのは、単精度の丸めが高い利得で増えて揺れているとき。仮のコンデンサを外す直前の答えを使う
            if (it > ${PLAIN}u) { tail++; if (tail >= 10u) { lam = 1.0; break; } }
        }
        if (lam > 0.0) { for (var i = tid; i < N; i += WG) { sVN[i] = sVI[i]; } }        // 収束の確認が取れなかった刻み
        // 3. 確定
        if (tid == 0u) { atomicStore(&wBad, 0u); }
        BARRIER
        for (var i = tid; i < N; i += WG) {
            let v = sVN[i];
            if (!(abs(v) < 1e3)) { atomicMax(&wBad, 1u); }      // 収束しないまま壊れた刻みは捨てて、前の電圧を保つ
            let slot = u32(nodeInfo[i].z);
            if (slot > 0u) { acc[EP + 1u + (slot - 1u) * BC + RUN.t0 + t] = v; }
        }
        ${P.NI ? 'for (var j = tid; j < ND; j += WG) { let slot = u32(nodeInfo[N + j].z); if (slot > 0u) { acc[EP + 1u + (slot - 1u) * BC + RUN.t0 + t] = sE[NS + j]; } }' : ''}
        BARRIER
        let ok = atomicLoad(&wBad) == 0u;
        if (ok) { for (var p = tid; p < EP; p += WG) { acc[p] += current(p) * RUN.dt; } }
        if (tid == 0u) { wIt = max(wIt, it); }
        BARRIER
        if (ok) { for (var i = tid; i < N; i += WG) { sV[i] = sVN[i]; } }
        BARRIER
    }
    for (var i = tid; i < N; i += WG) { let c = nodeInfo[i]; if (c.x > 0.0) { q[u32(c.w)] = sV[i] * c.x; } }
    ${P.NI ? 'for (var j = tid; j < ND; j += WG) { let c = nodeInfo[N + j]; q[u32(c.w)] = sE[NS + j] * c.x; } for (var s = tid; s < NS + ND; s += WG) { icState[OFF_E + s] = bitcast<u32>(sE[s]); }' : ''}
    if (tid == 0u) { acc[EP] = f32(wIt); }
}
`;
        for (const [k, at] of moved) code = shift(code, k, at);
        code = code.replace(/BARRIER/g, moved.length ? 'workgroupBarrier(); storageBarrier();' : 'workgroupBarrier();');
        return { code, big, moved: moved.map((m) => m[0]) };
    };

    async function createDK(device, f, opt = {}) {
        const dt = opt.dt, batchCap = opt.batchCap ?? 1024;
        const maxIt = 250, stepTol = opt.stepTol ?? 1e-4, maxStep = opt.maxStep ?? 0.5, maxStepOp = opt.maxStepOp ?? 1e6;      // 収束の幅 1e-4 V（1e-5 と結果は同じで 1 割速い。1e-3 では 48 kHz の刻みで壊れた）
        const probes = opt.probes ?? [];
        const P = plan(f);
        const { N, EP, NE, MP, NS, ND, NI } = P;
        const wg = Math.min(opt.wg ?? 256, device.limits.maxComputeInvocationsPerWorkgroup, device.limits.maxComputeWorkgroupSizeX), Y = symbolic(P, f), room = Math.min(opt.room ?? 1e9, device.limits.maxComputeWorkgroupStorageSize);
        if (N === 0) throw new Error('createDK: 接点がありません');
        const S = GPUBufferUsage.STORAGE, DST = GPUBufferUsage.COPY_DST, SRC = GPUBufferUsage.COPY_SRC, U = GPUBufferUsage.UNIFORM;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage, mappedAtCreation: true });
            new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            b.unmap();
            return b;
        };
        const W = wgslTick(P, Y, { dt, batchCap, maxIt, stepTol, wg, room, type: f.partType, gated: new Set([T.PIN, T.CONTACT]) });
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
        const NA = f.N;
        const q = new Float32Array(NA);
        if (opt.initV) for (let n = 0; n < NA; n++) q[n] = f.nodeC[n] > 0 ? opt.initV[n] * f.nodeC[n] : 0;
        const accLen = EP + 1 + probes.length * batchCap;
        const B = {
            nodeInfo: buf(nodeInfo, S), partH: buf(partH, S), partX: buf(partX, S | DST), partP: buf(partP, S | DST),
            nlTab: buf(nlTab, S), portTab: buf(portTab, S), srcTab: buf(srcTab, S | DST), mat: buf(Y.cf, S | DST), tab: buf(Y.tab, S), big: buf(new Float32Array(Math.max(4, W.big)), S),
            run: buf(new Uint32Array(8), U | DST),
            scales: buf(new Float32Array(CHUNK), S | DST), q: buf(q, S | SRC | DST), acc: buf(new Float32Array(accLen), S | SRC),
        };
        if (NI) {
            const st = new Uint32Array(P.stateLen + NS + ND), stF = new Float32Array(st.buffer);
            if (opt.initIc && opt.initIc.length >= P.stateLen) st.set(opt.initIc.subarray(0, P.stateLen));
            P.driven.forEach((n, j) => { stF[P.stateLen + NS + j] = opt.initV?.[n] ?? 0; });
            B.icDef = buf(P.def, S); B.icState = buf(st, S | SRC | DST);
        }
        const tickMod = await compile(device, opt.patch ? opt.patch(W.code) : W.code, 'dk');
        const ro = 'read-only-storage', C = GPUShaderStage.COMPUTE;
        const names = ['nodeInfo', 'partH', 'partX', 'partP', 'nlTab', 'portTab', 'srcTab', 'mat'];
        const l0r = device.createBindGroupLayout({ entries: names.map((k, i) => ({ binding: i, visibility: C, buffer: { type: ro } })) });
        const g0r = device.createBindGroup({ layout: l0r, entries: ['nodeInfo', 'partH', 'partX', 'partP', 'nlTab', 'portTab', 'srcTab', 'mat'].map((k, i) => ({ binding: i, resource: { buffer: B[k] } })) });
        const lTick = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, buffer: { type: 'uniform' } }, { binding: 1, visibility: C, buffer: { type: ro } },
            { binding: 2, visibility: C, buffer: { type: 'storage' } }, { binding: 3, visibility: C, buffer: { type: 'storage' } }, { binding: 4, visibility: C, buffer: { type: ro } }, { binding: 5, visibility: C, buffer: { type: 'storage' } }] });
        const gTick = device.createBindGroup({ layout: lTick, entries: ['run', 'scales', 'q', 'acc', 'tab', 'big'].map((k, i) => ({ binding: i, resource: { buffer: B[k] } })) });
        const lIc = NI ? device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, buffer: { type: ro } }, { binding: 1, visibility: C, buffer: { type: 'storage' } }] }) : null;
        const gIc = NI ? device.createBindGroup({ layout: lIc, entries: [{ binding: 0, resource: { buffer: B.icDef } }, { binding: 1, resource: { buffer: B.icState } }] }) : null;
        const tickPipe = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: NI ? [l0r, lTick, lIc] : [l0r, lTick] }), compute: { module: tickMod, entryPoint: 'main' } });

        let capK = 1, ampOn = 1, tick = 0, lastScale = 1;
        // 電源の立ち上がり（circuit.riseNs）: create と同じく、刻みの時刻で 0 → 1
        const scaleAt = (k) => f.riseNs > 0 ? Math.min(1, (k * dt) / f.riseNs) : 1;
        const swOn = (p) => partX[4 * p + 2] === 1;
        function precompute() { Y.coefs(dt, capK, swOn); device.queue.writeBuffer(B.mat, 0, Y.cf); }       // つまみ、電源、スイッチが変わったとき
        precompute();
        const runWords = new ArrayBuffer(32), runU = new Uint32Array(runWords), runF = new Float32Array(runWords), scales = new Float32Array(CHUNK);
        const freeReadbacks = [];
        const rbBytes = (NA + accLen) * 4;
        const chunk = Math.max(16, Math.min(CHUNK, Math.floor(1e6 / (maxIt * (4 + 0.35 * (Y.nUp + Y.nDown) + Y.ops / 400)))));      // どの刻みも収束しなくても、1 回の投入が 1 秒ほどで済む長さ（2 秒で GPU のドライバーに止められる）
        async function runBatch(n, { read = true } = {}) {
            if (n > batchCap) throw new Error(`n = ${n} が batchCap = ${batchCap} を超えています`);
            const t0 = performance.now();
            for (let done = 0; done < n; done += chunk) {
                const m = Math.min(chunk, n - done);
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
            if (s !== NONE && f.partType[p] === T.VSRC) { srcF[4 * s + 2] = 1 / f.partP0[p]; device.queue.writeBuffer(B.srcTab, 16 * s, srcTab, 4 * s, 4); }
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
        return { kind: 'dk', N, EL: 0, EP, NC: 1, NE, MP, NS, slots: Y.nSlot, ops: Y.ops, levels: [Y.nUp, Y.nDown], moved: W.moved, dt, batchCap, K: MP, vramBytes: Object.values(B).reduce((s, b) => s + b.size, 0),
            get tick() { return tick; }, runBatch, setPart, settle, voltage, destroy,
            setInput, setAllInputs, readIcState, icExt: P.ext };
    }

    SE.createDK = createDK;
    SE.planDK = plan;
})(typeof window !== 'undefined' ? window : globalThis);

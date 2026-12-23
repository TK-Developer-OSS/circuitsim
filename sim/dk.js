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
// 使える素子: 抵抗、ダイオード、コンデンサ、電圧源、オペアンプ（入力段と出力段）。配線素子・NMOS・スイッチ・IC の端子のある回路は止まる。
// 大きさの上限: 接点 32、ポート 32、非線形の素子 32、電圧源 8、部品 256（1 つのワークグループの共有メモリに載る大きさ）。
(function dkFactory(global) {
    'use strict';
    const SE = global.SimEngine;
    const T = SE.TYPE;
    const LIM = { N: 32, MP: 32, NE: 32, NS: 8, EP: 256 };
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

    // 回路を DK 法の表にする（ホストでするのは、素子と接点の番号の並べ替えだけ。数値の計算は GPU）
    function plan(f) {
        const N = f.N, EP = f.EP;
        if (f.EL) throw new Error('createDK: 配線素子のある回路は未対応です');
        if (f.inputs) throw new Error('createDK: スイッチのある回路は未対応です');
        if (f.ic?.NI) throw new Error('createDK: IC のある回路は未対応です');
        const ok = new Set([T.RESISTOR, T.DIODE, T.CAP, T.VSRC, T.OPGM, T.OPOUT]);
        for (let p = 0; p < EP; p++) if (!ok.has(f.partType[p])) throw new Error(`createDK: 種類 ${f.partType[p]} の素子は未対応です`);
        const ports = [], nl = [], src = [];
        // 1 回の修正の上限: ダイオードのポートだけ（指数関数で飛びすぎない）。オペアンプのポートは 1 刻みに何 V も動くので、上限 lim.op
        const port = (a, b, kind, slot = 0) => { ports.push([a, b, kind, nl.length, slot]); return ports.length - 1; };      // 素子の番号（これから nl に足す番号）と、その素子の何本目のポートか
        for (let p = 0; p < EP; p++) {
            const t = f.partType[p], a = f.partA[p], b = f.partB[p], g = f.partG[p], d = f.partD[p];
            if (t === T.DIODE) nl.push([p, port(a, b, 'd'), NONE]);
            else if (t === T.OPGM) nl.push([p, port(g, d, 'op'), NONE]);
            else if (t === T.OPOUT) nl.push([p, port(g, d, 'op'), port(b, g, 'op', 1)]);       // (X − V−, V+ − X)
            else if (t === T.VSRC) src.push(p);
        }
        const NE = nl.length, MP = ports.length, NS = src.length;
        const over = [['接点', N, LIM.N], ['ポート', MP, LIM.MP], ['非線形の素子', NE, LIM.NE], ['電圧源', NS, LIM.NS], ['部品', EP, LIM.EP]].find(([, v, m]) => v > m);
        if (over) throw new Error(`createDK: ${over[0]}が ${over[1]} 個あり、上限 ${over[2]} を超えています`);
        const srcOf = new Uint32Array(Math.max(1, EP)).fill(NONE);
        src.forEach((p, s) => { srcOf[p] = s; });
        return { N, EP, NE, MP, NS, ports, nl, src, srcOf };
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
@group(0) @binding(1) var<storage, read> partH: array<vec4<u32>>;         // (種類, a, b, g)
@group(0) @binding(2) var<storage, read> partX: array<vec4<u32>>;         // (d, 電源の番号, -, -)
@group(0) @binding(3) var<storage, read> partP: array<vec4<f32>>;         // 素子の定数（flatten の p0〜p3 のまま）
@group(0) @binding(4) var<storage, read> nlTab: array<vec4<u32>>;         // (部品, ポート 0, ポート 1, -)
@group(0) @binding(5) var<storage, read> portTab: array<vec4<u32>>;       // (+ の接点, − の接点, 1 回の修正の上限 [V]（f32 のビット）, 素子 | 何本目 << 16)
@group(0) @binding(6) var<storage, read> srcTab: array<u32>;              // 電源 → 部品
@group(0) @binding(7) var<storage, ${matRW ? 'read_write' : 'read'}> mat: array<f32>;           // M（N × NX）、Z（N × NE）、K（MP × NE）
const OFF_Z = ${P.N * (P.N + P.NS)}u;
const OFF_K = ${P.N * (P.N + P.NS) + P.N * P.NE}u;
fn isFixed(n: u32) -> bool { return nodeInfo[n].x <= 0.0; }
fn smax(a: f32, b: f32) -> vec2<f32> {           // なめらかな max（幅 50 mV）と、a による微分（engine.js と同じ）
    let d = a - b;
    let r = sqrt(d * d + 0.0025);
    return vec2<f32>(0.5 * (a + b + r), 0.5 * (1.0 + d / r));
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
            if (h.x == ${T.RESISTOR}u) { stampG(a, b, 1.0 / q.x); }
            else if (h.x == ${T.CAP}u) {
                let g = q.x / (PR.dt * PR.capK);
                stampG(a, b, g);
                if (!isFixed(a)) { W[a * CT + CH + a] += g; W[a * CT + CH + b] -= g; }
                if (!isFixed(b)) { W[b * CT + CH + b] += g; W[b * CT + CH + a] -= g; }
            } else if (h.x == ${T.VSRC}u) {
                let g = 1.0 / q.x;
                let s = partX[p].y;
                stampG(a, b, g);
                if (!isFixed(a)) { W[a * CT + CH + N + s] += g; }
                if (!isFixed(b)) { W[b * CT + CH + N + s] -= g; }
            } else if (h.x == ${T.OPGM}u) { stampG(a, b, 1.0 / q.x); }
            else if (h.x == ${T.OPOUT}u) {          // 線形の部分 g·(out − X)、a → b
                let g = 1.0 / q.x;
                let x = h.w;
                if (!isFixed(a)) { W[a * CT + a] += g; W[a * CT + x] -= g; }
                if (!isFixed(b)) { W[b * CT + a] -= g; W[b * CT + x] += g; }
            }
        }
        for (var e = 0u; e < NE; e++) {
            let h = partH[nlTab[e].x];
            if (!isFixed(h.y)) { W[h.y * CT + CP + e] += 1.0; }
            if (!isFixed(h.z)) { W[h.z * CT + CP + e] -= 1.0; }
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
var<workgroup> sE: array<f32, ${Math.max(1, P.NS)}>;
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
var<workgroup> wDone: u32;
var<workgroup> wIt: u32;

// 非線形の素子 e の電流と、ポートの電圧による微分（ポート 0、ポート 1）を sI、sD0、sD1 に書く
fn evalNl(e: u32) {
    let t = nlTab[e];
    let h = partH[t.x];
    let q = partP[t.x];
    let u = sP[t.y];
    if (h.x == ${T.DIODE}u) { let c = diode(u, q.x, q.y); sI[e] = c.x; sD0[e] = c.y; sD1[e] = 0.0; }
    else if (h.x == ${T.OPGM}u) {
        let th = tanh(clamp(q.y * u / q.z, -15.0, 15.0));
        sI[e] = -q.z * th; sD0[e] = -q.y * (1.0 - th * th); sD1[e] = 0.0;
    } else {
        let g = 1.0 / q.x;
        let tg = opTarget(u, sP[t.z], q.y, q.z);
        sI[e] = g * (u - tg.x); sD0[e] = g * (1.0 - tg.y); sD1[e] = -g * tg.z;
    }
}
fn eSrc(s: u32, tick: u32) -> f32 {
    let q = partP[srcTab[s]];
    let w = q.w * RUN.dt * 1e-9;           // 1 刻みに進む周期の数
    let ph = fract(fract(f32(tick >> 12u) * (w * 4096.0)) + f32(tick & 4095u) * w);
    return q.y + select(0.0, q.z * sin(6.2831853 * ph), RUN.ampOn != 0u);
}
// 部品 p の a → b の電流（確定した電圧で。部品の電荷の合計に使う）
fn current(p: u32) -> f32 {
    let h = partH[p];
    let q = partP[p];
    let va = sVN[h.y];
    let vb = sVN[h.z];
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
            let te = nlTab[e];
            sJ[r * JW + te.y] += k * sD0[e];
            if (te.z != NONE) { sJ[r * JW + te.z] += k * sD1[e]; }
        }
        sJ[r * JW + MP] = g;
    }
}
// ガウス・ジョルダン法。処理した列は書き換えず、それより右の列と、ピボットの行以外の行だけ更新する。pivot はワークグループで同じ値
fn solveJ(tid: u32, pivot: bool) {
    for (var col = 0u; col < MP; col++) {
        if (pivot) {
            if (tid == 0u) {
                var pv = col;
                var best = abs(sJ[col * JW + col]);
                for (var r = col + 1u; r < MP; r++) { let a = abs(sJ[r * JW + col]); if (a > best) { best = a; pv = r; } }
                if (pv != col) { for (var j = col; j <= MP; j++) { let tt = sJ[col * JW + j]; sJ[col * JW + j] = sJ[pv * JW + j]; sJ[pv * JW + j] = tt; } }
            }
            workgroupBarrier();
        }
        let inv = 1.0 / sJ[col * JW + col];
        for (var j = col + 1u + tid; j <= MP; j += WG) {
            let cj = sJ[col * JW + j] * inv;
            for (var r = 0u; r < MP; r++) { if (r != col) { sJ[r * JW + j] -= sJ[r * JW + col] * cj; } }
        }
        workgroupBarrier();
    }
}

@compute @workgroup_size(${WG})
fn main(@builtin(local_invocation_index) tid: u32) {
    for (var i = tid; i < N * NX; i += WG) { sM[i] = mat[i]; }
    for (var i = tid; i < N * NE; i += WG) { sZ[i] = mat[OFF_Z + i]; }
    for (var i = tid; i < MP * NE; i += WG) { sK[i] = mat[OFF_K + i]; }
    for (var i = tid; i < N; i += WG) { let c = nodeInfo[i].x; sV[i] = select(0.0, q[i] / c, c > 0.0); }
    for (var p = tid; p < EP; p += WG) { sAcc[p] = select(acc[p], 0.0, RUN.t0 == 0u); }
    if (tid == 0u) { wIt = select(u32(acc[EP]), 0u, RUN.t0 == 0u); }
    workgroupBarrier();
    let n = RUN.n;
    for (var t = 0u; t < n; t++) {
        let tick = RUN.tick0 + t;
        let scale = scales[t];
        for (var i = tid; i < N; i += WG) { if (isFixed(i)) { sV[i] = nodeInfo[i].y * scale; } }
        for (var s = tid; s < NS; s += WG) { sE[s] = eSrc(s, tick); }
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
                for (var r = tid; r < MP; r += WG) { sX[r] = sJ[r * JW + MP] / sJ[r * JW + r]; }
                workgroupBarrier();
            }
            for (var r = tid; r < MP; r += WG) {
                let lim = bitcast<f32>(portTab[r].z);
                let x = clamp(sX[r], -lim, lim);
                sP[r] -= x;
                atomicMax(&wStep, bitcast<u32>(abs(x)));
            }
            workgroupBarrier();
            it++;
            if (tid == 0u) { wDone = select(0u, 1u, bitcast<f32>(atomicLoad(&wStep)) < TOL); }
            if (workgroupUniformLoad(&wDone) != 0u) { break; }
        }
        // 3. 接点の電圧。素子の電流は、最後の反復の始めに求めた値を使う（その後の修正は収束の幅より小さい）
        ${o.reeval ? 'for (var e = tid; e < NE; e += WG) { evalNl(e); } workgroupBarrier();' : ''}
        for (var i = tid; i < N; i += WG) {
            var v = sVL[i];
            for (var e = 0u; e < NE; e++) { v -= sZ[i * NE + e] * sI[e]; }
            sVN[i] = v;
            let slot = u32(nodeInfo[i].z);
            if (slot > 0u) { acc[EP + 1u + (slot - 1u) * BC + RUN.t0 + t] = v; }
        }
        workgroupBarrier();
        for (var p = tid; p < EP; p += WG) { sAcc[p] += current(p) * RUN.dt; }
        if (tid == 0u) { wIt = max(wIt, it); }
        workgroupBarrier();
        for (var i = tid; i < N; i += WG) { sV[i] = sVN[i]; }
        workgroupBarrier();
    }
    for (var i = tid; i < N; i += WG) { let c = nodeInfo[i].x; if (c > 0.0) { q[i] = sV[i] * c; } }
    for (var p = tid; p < EP; p += WG) { acc[p] = sAcc[p]; }
    if (tid == 0u) { acc[EP] = f32(wIt); }
}
`;

    async function createDK(device, f, opt = {}) {
        const dt = opt.dt, batchCap = opt.batchCap ?? 1024;
        const maxIt = opt.maxIt ?? 50, stepTol = opt.stepTol ?? 1e-4, maxStep = opt.maxStep ?? 0.5, maxStepOp = opt.maxStepOp ?? 1e6;      // 収束の幅 1e-4 V（1e-5 と結果は同じで 1 割速い。1e-3 では 48 kHz の刻みで壊れた）
        const probes = opt.probes ?? [];
        const P = plan(f);
        // サブグループ: デバイスが subgroups を持ち（initDevice が頼む）、ポートが 31 本まで。opt.sg = false で切る
        const sg = opt.sg !== false && device.features.has('subgroups') && P.MP > 0 && P.MP < 32;
        const { N, EP, NE, MP, NS } = P;
        const S = GPUBufferUsage.STORAGE, DST = GPUBufferUsage.COPY_DST, SRC = GPUBufferUsage.COPY_SRC, U = GPUBufferUsage.UNIFORM;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage, mappedAtCreation: true });
            new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            b.unmap();
            return b;
        };
        const nodeInfo = new Float32Array(4 * N);
        for (let n = 0; n < N; n++) { nodeInfo[4 * n] = f.nodeC[n]; nodeInfo[4 * n + 1] = f.nodeFixed[n]; }
        probes.forEach((n, i) => { nodeInfo[4 * n + 2] = i + 1; });
        const partH = new Uint32Array(4 * Math.max(1, EP)), partX = new Uint32Array(4 * Math.max(1, EP)), partP = new Float32Array(4 * Math.max(1, EP));
        const packP = (p) => { partP[4 * p] = f.partP0[p]; partP[4 * p + 1] = f.partP1[p]; partP[4 * p + 2] = f.partP2[p]; partP[4 * p + 3] = f.partP3[p]; };
        for (let p = 0; p < EP; p++) {
            partH.set([f.partType[p], f.partA[p], f.partB[p], f.partG[p]], 4 * p);
            partX.set([f.partD[p], P.srcOf[p], 0, 0], 4 * p);
            packP(p);
        }
        const nlTab = new Uint32Array(4 * Math.max(1, NE));
        P.nl.forEach(([p, a, b], e) => nlTab.set([p, a, b, 0], 4 * e));
        const portTab = new Uint32Array(4 * Math.max(1, MP)), portLim = new Float32Array(portTab.buffer);
        P.ports.forEach(([a, b, kind, e, slot], r) => { portTab.set([a, b], 4 * r); portLim[4 * r + 2] = kind === 'd' ? maxStep : maxStepOp; portTab[4 * r + 3] = e | slot << 16; });
        const srcTab = new Uint32Array(Math.max(1, NS));
        P.src.forEach((p, s) => { srcTab[s] = p; });
        const matLen = N * (N + NS) + N * NE + MP * NE;
        const q = new Float32Array(N);
        if (opt.initV) for (let n = 0; n < N; n++) q[n] = f.nodeC[n] > 0 ? opt.initV[n] * f.nodeC[n] : 0;
        const accLen = EP + 1 + probes.length * batchCap;
        const B = {
            nodeInfo: buf(nodeInfo, S), partH: buf(partH, S), partX: buf(partX, S), partP: buf(partP, S | DST),
            nlTab: buf(nlTab, S), portTab: buf(portTab, S), srcTab: buf(srcTab, S), mat: buf(new Float32Array(Math.max(4, matLen)), S),
            pre: buf(new Float32Array([dt, 1, 0, 0]), U | DST), run: buf(new Uint32Array(8), U | DST),
            scales: buf(new Float32Array(CHUNK), S | DST), q: buf(q, S | SRC | DST), acc: buf(new Float32Array(accLen), S | SRC),
        };
        const [preMod, tickMod] = await Promise.all([compile(device, wgslPre(P), 'dk-pre'), compile(device, wgslTick(P, { batchCap, maxIt, stepTol, pivot: opt.pivot === true, predict: opt.predict === true, reeval: opt.reeval === true, sg }), 'dk-tick')]);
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
        const prePipe = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [l0, lPre] }), compute: { module: preMod, entryPoint: 'main' } });
        const tickPipe = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [l0r, lTick] }), compute: { module: tickMod, entryPoint: 'main' } });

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
        const rbBytes = (N + accLen) * 4;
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
                pass.setPipeline(tickPipe); pass.setBindGroup(0, g0r); pass.setBindGroup(1, gTick); pass.dispatchWorkgroups(1); pass.end();
                if (read && done + m >= n) {
                    var rb = freeReadbacks.pop() ?? device.createBuffer({ size: rbBytes, usage: DST | GPUBufferUsage.MAP_READ });
                    enc.copyBufferToBuffer(B.q, 0, rb, 0, N * 4);
                    enc.copyBufferToBuffer(B.acc, 0, rb, N * 4, accLen * 4);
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
            out.q = all.subarray(0, N);
            out.lineAcc = new Float32Array(0);
            out.partAcc = all.subarray(N, N + EP);
            out.iters = all.subarray(N + EP, N + EP + 1);
            out.probe = probes.map((_, i) => all.subarray(N + EP + 1 + i * batchCap, N + EP + 1 + i * batchCap + n));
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
        const voltage = (out, n) => f.nodeC[n] > 0 ? out.q[n] / f.nodeC[n] : f.nodeFixed[n] * out.scale;
        const destroy = () => { Object.values(B).forEach(b => b.destroy()); freeReadbacks.forEach(b => b.destroy()); };
        return { kind: 'dk', N, EL: 0, EP, NC: 1, NE, MP, NS, sg, dt, batchCap, K: MP, vramBytes: Object.values(B).reduce((s, b) => s + b.size, 0),
            get tick() { return tick; }, runBatch, setPart, settle, voltage, destroy,
            setInput() {}, setAllInputs() {}, readIcState: async () => null, icExt: [] };
    }

    SE.createDK = createDK;
    SE.planDK = plan;
})(typeof window !== 'undefined' ? window : globalThis);

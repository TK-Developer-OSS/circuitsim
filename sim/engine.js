// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 新しい計算エンジン（WebGPU 専用。CPU 版は作らない）。
//
// 1 刻み = ディスパッチ 2 回。ディスパッチの境目が回路全体の同期になる。
//   A. 配線（1 スレッド = 配線素子 1 個）: 刻みの始めの電圧で電流を更新する（LC はしご、陽的）
//   B. クラスタ（1 スレッド = クラスタ 1 個）:
//        自分のノードに配線のパケットを足す → 部品でつながったノードの塊をニュートン法で解く（後退オイラー）
//        → 求めた電圧で部品のパケットを決めて電荷を確定する
// クラスタ = 配線以外の部品（抵抗・NMOS・スイッチ・LED。ゲートも含む）でつながった浮きノードの連結成分。
// 部品のないノードは 1 個だけのクラスタにして、同じディスパッチで配線のパケットだけ足す。
// 部品は必ず 1 つのクラスタだけが持つので、電荷の書き込みは競合せず、電荷は厳密に保存される。
//
// 状態（電荷・配線の電流）は VRAM に置いたままにする。runBatch(n) が n 刻みを 1 つのコマンドバッファで
// 進め、最後に表示用の値（全ノードの電荷、素子ごとのパケットの合計、プローブの全刻み）だけを読み戻す。
// データは平らな型付き配列（項目ごとの配列）で、回路の規模に比例した大きさしか持たない。
//
// 単位は packet_sim.js と同じ（V、mA、ns、pC、kΩ、pF、µH）。
(function simEngineFactory(global) {
    'use strict';
    const DEVS = global.SimDev ?? { wgsl: '' };     // バスにつながる装置（FT245RL、SD カード）の中身（sim/dev.js。先に読み込んでおく）
    const I88DEF = global.SimI88;       // 8088 の命令の定義（sim/i8088.js。先に読み込んでおく）
    const AVRDEF = global.SimAvr;       // ATmega328P の命令と周辺（sim/avr.js。先に読み込んでおく）
    const Z80DEF = global.SimZ80;       // Z80 の命令の定義（sim/z80.js。先に読み込んでおく）

    // 6〜9 はアナログの素子（create の集中定数だけが扱う。ほかの版は analogGuard で止まる）:
    //   6 コンデンサ（a, b。p0 = 容量 [pF]）、7 電圧源（a = +、b = −。p0 = 内部抵抗 [kΩ]、p1 = 直流 [V]、p2 = 正弦波の振幅 [V]、p3 = 周波数 [Hz]）
    //   8 オペアンプの入力段（a = 中の接点、b = V−、g = +入力、d = −入力。p0 = 出力抵抗 Ro [kΩ]、p1 = gm [mA/V]、p2 = 頭打ちの電流 [mA]）
    //   9 オペアンプの出力段（a = 出力、b = V+、g = 中の接点、d = V−。p0 = 出力抵抗 [kΩ]、p1 = V+ からの電圧の落ち、p2 = V− からの電圧の落ち）
    //   10 バイポーラトランジスタのコレクタ → エミッタの電流（g = ベース。p0 = 飽和電流、p1 = kT/q、p2 = +1 NPN / −1 PNP）、11 P チャネル MOSFET（p0 = しきい値の大きさ、p1 = 導通係数）
    //   12 IC の中身が開け閉めする接点（リレー、アナログスイッチ。p0 = 抵抗、p1 = IC の番号、p2 = ビット）。DK 法の版だけが扱う
    const TYPE = { RESISTOR: 0, NMOS: 1, SWITCH: 2, LINE: 3, DIODE: 4, PIN: 5, CAP: 6, VSRC: 7, OPGM: 8, OPOUT: 9, BJT: 10, PMOS: 11, CONTACT: 12 };
    const hasGate = (t) => t === TYPE.NMOS || t === TYPE.OPGM || t === TYPE.OPOUT || t === TYPE.BJT || t === TYPE.PMOS;       // g をつながった接点として扱う種類
    const hasD = (t) => t === TYPE.OPGM || t === TYPE.OPOUT;                            // 4 本目の端子 d を持つ種類
    // アナログの素子のある回路は、create（集中定数）だけで動かす。ほかの版では理由つきで止める
    function analogGuard(f, who) {
        if (f.partType.some(t => t >= TYPE.CAP)) throw new Error(`${who}: コンデンサ・電圧源・オペアンプのある回路は未対応です（集中定数の版で動かしてください）`);
    }
    const LOGIC = global.SimLogic;      // 74 / 4000 の状態機械（sim/logic_db.js。先に読み込んでおく）
    const NONE = 0xffffffff;
    const FIXED = 0xff;             // クラスタ内の番号の代わりに入れる「電圧固定のノード」の印
    const ROW_GROUPS = 32768;       // dispatch の 1 行のワークグループ数（これを超えたら 2 次元にする）
    const DIODE_XMAX = 50;

    // PacketSim の回路（オブジェクトの配列）を平らな型付き配列にする
    function flatten(circuit) {
        const N = circuit.nodes.length;
        const lines = [], parts = [];
        circuit.elements.forEach((e, k) => (e.type === TYPE.LINE ? lines : parts).push(k));
        const f = {
            N, EL: lines.length, EP: parts.length, inputs: circuit.switches.length, riseNs: circuit.riseNs,
            nodeC: new Float32Array(N), nodeFixed: new Float32Array(N),
            lineFrom: new Uint32Array(lines.length), lineTo: new Uint32Array(lines.length),
            lineL: new Float32Array(lines.length), lineR: new Float32Array(lines.length),
            partType: new Uint32Array(parts.length), partA: new Uint32Array(parts.length),
            partB: new Uint32Array(parts.length), partG: new Uint32Array(parts.length),   // G = ゲートのノード、スイッチは入力番号
            partP0: new Float32Array(parts.length), partP1: new Float32Array(parts.length),
            partP2: new Float32Array(parts.length), partP3: new Float32Array(parts.length), partD: new Uint32Array(parts.length),   // アナログの素子の定数と 4 本目の端子
            lineIndex: lines, partIndex: parts,       // 元の素子番号
        };
        circuit.nodes.forEach((n, k) => { f.nodeC[k] = n.fixed === null ? n.c : 0; f.nodeFixed[k] = n.fixed ?? 0; });
        lines.forEach((k, i) => { const e = circuit.elements[k]; f.lineFrom[i] = e.from; f.lineTo[i] = e.to; f.lineL[i] = e.l; f.lineR[i] = e.r; });
        parts.forEach((k, i) => {
            const e = circuit.elements[k];
            f.partType[i] = e.type; f.partA[i] = e.from; f.partB[i] = e.to; f.partG[i] = e.gate;
            if (e.type === TYPE.NMOS) { f.partP0[i] = e.vth; f.partP1[i] = e.k; }
            else if (e.type === TYPE.DIODE) { f.partP0[i] = e.is; f.partP1[i] = e.nvt; }
            else if (e.type >= TYPE.CAP) { [f.partP0[i], f.partP1[i], f.partP2[i], f.partP3[i]] = [...e.p, 0, 0, 0, 0]; f.partD[i] = e.d ?? 0; }
            else { f.partP0[i] = e.r; if (e.nc) f.partP1[i] = 1; }       // スイッチの nc = 1: 離している間につながる側
        });
        f.ic = flattenIcs(circuit, parts);
        f.xfer = parts.map((k) => circuit.elements[k].xfer ?? null);       // フォトカプラ: LED の電流に比例した電流 [流れ出す接点, 流れ込む接点, 倍率]
        return f;
    }

    // ---------------------------------------------------------------- IC（中身 = 真理値表と伝搬遅延、端子 = 簡単なアナログ特性）
    // IC の端子 1 本は「部品」1 つ（種類 5）として、端子の接点の式に入る。端子の電流は自分の接点の電圧だけで決まる:
    //   流れ出す枝: 接点の電圧が vUp より低いとき、gUp·(vUp − v) を接点へ押し出す（High 出力、入力の漏れ）
    //   引き込む枝: 接点の電圧が vDn より高いとき、gDn·(v − vDn) を接点から引き込む（Low 出力）
    //   g を負の値で渡すと、その枝は電圧の向きにかかわらず効く（|g| の抵抗）。CMOS の出力（トランジスタは両方向に流れる）に使う
    //   CMOS の入力は、保護ダイオードを 2 本の枝で表す（GND − 0.5 V より下で押し出し、電源 + 0.5 V より上で引き込む）
    //   一定の電流 i0（電源端子と GND 端子。IC が使う電流の合計）
    // この (gUp, vUp, gDn, vDn, i0) を、IC のパス（1 スレッド = IC 1 個）が刻みごとに決めて、部品の表に書く:
    //   入力の電圧（前の刻み）をしきい値で 0 / 1 にする → 真理値表を引く → 伝搬遅延だけ続いたら出力を切り替える → 出力をなまらせて端子の強さにする
    // 端子どうしは IC の中身を通して 1 刻み遅れでつながるので、端子が何本あっても接点のクラスタは大きくならない。
    // 電源端子の電流は「前の刻みに各端子が押し出した / 引き込んだ電流の合計 + 自己消費」。電源が下がると出力は弱くなり、やがて止まる。
    //
    // flattenIcs の結果: def = u32 の表（f32 はビットのまま入れる）
    //   IC ごとの見出し 8 個: (端子の表の位置, 端子の数, 真理値表の位置, 状態の位置, 定数の位置, 電源の接点, GND の接点, -)
    //   端子 4 個組: (接点, 役割 0 入力 / 1 出力 / 2 電源 / 3 GND, ビット番号, 部品の番号)。つながっていない所は NONE
    //   端子の役割 4 = 入力と出力を兼ねる足（データバス）。ビット番号 = 出力のビット | 入力のビット << 8
    //   定数 24 個: tpd, slew, vth, hyst, gH, dropH, gL, dropL, gIn, vInOpen, iccH, iccL, vMin, vSpan, tauRef, IC の番号,
    //              出力が両方向か（1 / 0）, 入力の保護ダイオードの通しやすさ（0 なら無し）,
    //              [整数] IC の種類, 種類ごとの状態の位置, 表の番地のマスク, [小数] 種類ごとの定数（発振器の半周期 ns）, 出力が引き込むだけか（オープンコレクタ）, しきい値 ÷ 電源の電圧（0 なら定数のしきい値）
    //   状態（別のバッファ）: (初期化済みの印, 電源, GND, 入力のビット列, 出力のビット列, 出力の有効のビット列,
    //                        出力ごとに (切り替え待ちの時間, なまらせた出力 0〜1, 今回の遅延のゆらぎ, 前の切り替えからの時間), 種類ごとの状態)。初期化済みの印は刻みの通し番号を兼ねる
    //
    // IC の種類（packet_sim.js の IC_KIND）。中身は変数と表で持ち、電気的に扱うのは足だけ（駆動の強さ、電源が下がると弱まって止まる、なまり、遅延）:
    //   0 表: 出力 = 表[入力]            1 ラッチ（74HC573）: LE が High の間 Q = D。/OE が High なら出力を切る
    //   2 ROM: 出力 = 表[アドレス]。/CE と /OE が Low のときだけ出す
    //   3 RAM: 中身は状態の配列。/CE と /WE が Low の間、データの足の値を書く。/CE と /OE が Low で /WE が High のとき出す
    //   4 発振器: 半周期ごとに出力を反転     5 Z80: クロックの縁ごとに進む状態機械（下の icZ80）
    // IC のシェーダーから、回路に無い種類の中身（Z80、装置）を抜く。コンパイルにかかる時間が、Z80 の無い回路で大きく減る
    function onlyKinds(src, ext) {
        const strip = (tag) => { src = src.replace(new RegExp(`// <${tag}>[\\s\\S]*?// </${tag}>`, 'g'), ''); };
        if (!ext.some(e => e.kind === 5)) strip('z80');
        if (!ext.some(e => e.kind >= 6 && e.kind < 14)) strip('dev');
        src = src.replace('// <seq>', () => LOGIC?.wgsl(ext.filter(e => e.kind === 15).map(e => e.variant)) ?? '');
        if (!ext.some(e => e.kind === 14)) strip('avr');
        if (!ext.some(e => e.kind === 11)) strip('i88');
        return src;
    }
    function flattenIcs(circuit, parts) {
        const ics = circuit.ics ?? [];
        if (!ics.length) return { NI: 0 };
        const partOf = new Map(parts.map((k, i) => [k, i]));
        let size = 8 * ics.length, stateLen = 0;
        const luts = new Map();
        for (const ic of ics) { size += 4 * ic.pins.length + 24; if (!luts.has(ic.lut)) { luts.set(ic.lut, 0); size += ic.lut.length; } }
        const def = new Uint32Array(size), defF = new Float32Array(def.buffer);
        let pos = 8 * ics.length;
        // 状態の置き場所。中身の大きい IC（SD カード。bulk）は後ろへまとめる: 画面が毎コマ読み戻すのは、その手前（hotLen 語）まで
        const nOutOf = (ic) => (ic.kind === 14 ? 24 : ic.pins.filter(p => p.role === 1 || p.role === 4).length);
        const stOff = new Array(ics.length), init = [];
        let hotLen = -1;
        for (const bulk of [false, true]) ics.forEach((ic, i) => {
            if (!!ic.bulk !== bulk) return;
            stOff[i] = stateLen;
            const X = stateLen + 6 + 4 * nOutOf(ic);
            if (bulk && hotLen < 0) hotLen = X + (ic.imageAt ?? 0);
            if (ic.image) init.push({ off: X + (ic.imageAt ?? 0), data: ic.image });
            stateLen += 6 + 4 * nOutOf(ic) + (ic.stateWords ?? 0);
        });
        if (hotLen < 0) hotLen = stateLen;
        const ext = [];     // IC ごとの { kind, off = 種類ごとの状態の位置, len = その長さ }（画面が Z80 の実行の記録や RAM を読むのに使う）
        for (const lut of luts.keys()) { luts.set(lut, pos); def.set(lut, pos); pos += lut.length; }
        ics.forEach((ic, i) => {
            const h = 8 * i, e = ic.elec, nOut = nOutOf(ic), stateLen = stOff[i];
            const nodeOf = (role) => ic.pins.find(p => p.role === role)?.node ?? NONE;
            def[h] = pos; def[h + 1] = ic.pins.length; def[h + 2] = luts.get(ic.lut); def[h + 3] = stateLen;
            def[h + 5] = nodeOf(2); def[h + 6] = nodeOf(3);
            for (const p of ic.pins) { def[pos++] = p.node ?? NONE; def[pos++] = p.role; def[pos++] = p.bit; def[pos++] = p.elem >= 0 ? partOf.get(p.elem) : NONE; }
            def[h + 4] = pos;
            defF.set([e.tpd, e.slew, e.vth, e.hyst, 1 / e.rHigh, e.dropHigh, 1 / e.rLow, e.dropLow, 1 / e.rIn, e.vInOpen, e.iccH, e.iccL, e.vMin, e.vSpan, e.tauRef, i,
                e.bidir ? 1 : 0, e.rClamp ? 1 / e.rClamp : 0, 0, 0, 0, ic.param ?? 0, e.oc ? 1 : 0, e.vthR ?? 0], pos);
            // 定数 18〜20 は整数: IC の種類、種類ごとの状態の位置、表の番地のマスク（ROM は表の長さ − 1、RAM は持っている番地の数 − 1）
            def[pos + 18] = ic.kind ?? 0;
            def[pos + 19] = stateLen + 6 + 4 * nOut;
            ext.push({ kind: ic.kind ?? 0, variant: ic.kind === 15 ? ic.lut[0] : 0, off: stateLen + 6 + 4 * nOut, len: ic.stateWords ?? 0 });
            def[pos + 20] = (ic.kind === 3 ? ic.stateWords : ic.lut.length) - 1;
            pos += 24;
        });
        // init = 始めの状態に書いておくもの（SD カードの中身）。applyInit(状態) で書く
        const applyInit = (st, base = 0) => { for (const it of init) st.set(it.data, base + it.off); return st; };
        return { NI: ics.length, def, stateLen, hotLen, ext, init, applyInit };
    }

    // mode: 'wave' = 接点の電圧をそのまま持つ版（createWave）、'lumped' = 電荷を持つ版（create）
    const wgslIc = (WG, NI, mode, dbg = '') => wgslCommon(WG) + /* wgsl */ `
@group(1) @binding(0) var<storage, read> vq: array<f32>;                // 接点の電圧（wave）/ ノードの電荷（lumped）
@group(1) @binding(1) var<storage, read> nodeInfo: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read_write> part: array<vec4<u32>>;  // 端子の部品の (-, -, -, i0)、(gUp, vUp, gDn, vDn) を書く
@group(1) @binding(3) var<storage, read> icDef: array<u32>;
@group(1) @binding(4) var<storage, read_write> icState: array<u32>;
const NONE = 0xffffffffu;
fn V(n: u32) -> f32 {
    if (n == NONE) { return 0.0; }
    let info = nodeInfo[n];
    ${mode === 'wave' ? 'if (info.w > 0.0) { return info.y * T.scale; } return vq[n];' : 'if (info.x <= 0.0) { return info.y * T.scale; } return vq[n] / info.x;'}
}
fn P(par: u32, k: u32) -> f32 { return bitcast<f32>(icDef[par + k]); }

// ---- 種類ごとの中身。返り値 = (出したい出力のビット列, 出力を有効にする足のビット列)。X = 種類ごとの状態の位置
// ラッチの変種（表の先頭の語）: 0 = 素通しラッチ（74HC573。bit 8 = LE が High の間 Q = D）、1 = 縁で取り込む（74HC574。bit 8 = CLK の立ち上がり）、
//   2 = 3 状態バッファ（74HC541。いつも Q = D）。出力は bit 9 と bit 10（/OE、/G1、/G2）がどちらも Low のとき出す
fn icLatch(X: u32, lutStart: u32, inb: u32, first: bool) -> vec2<u32> {
    let variant = icDef[lutStart];
    var qv = icState[X];
    if (first && (qv & 0x80000000u) == 0u) { qv = 0u; }      // 最上位ビット = 引き継いだ値（消さない）
    qv &= 0xffu;
    // 74HC74（D フリップフロップ × 2。/CLR と /PRE は非同期。両方 Low の間は Q と /Q の両方が High）
    //   入力 bit 4k + 0 = D、1 = CLK、2 = /CLR、3 = /PRE（k = 0, 1）。出力 bit 2k = Q、2k + 1 = /Q。状態 = Q の 2 ビット、2 語目 = 前の CLK
    if (variant == 3u) {
        var qn = qv & 3u; var o = 0u;
        let pv = icState[X + 1u];
        for (var k = 0u; k < 2u; k++) {
            let b = inb >> (4u * k);
            var q = (qn >> k) & 1u; var both = false;
            if (((b >> 2u) & 1u) == 0u && ((b >> 3u) & 1u) == 0u) { both = true; q = 1u; }
            else if (((b >> 2u) & 1u) == 0u) { q = 0u; }
            else if (((b >> 3u) & 1u) == 0u) { q = 1u; }
            else if (((b >> 1u) & 1u) == 1u && ((pv >> k) & 1u) == 0u && !first) { q = b & 1u; }
            qn = (qn & ~(1u << k)) | (q << k);
            o |= select(q | ((1u - q) << 1u), 3u, both) << (2u * k);
        }
        icState[X + 1u] = ((inb >> 1u) & 1u) | (((inb >> 5u) & 1u) << 1u);
        icState[X] = qn;
        return vec2<u32>(o, 0xffu);
    }
    // 74LS161（4 ビットの同期カウンター。/CLR は非同期）: 入力 bit 0〜3 = A〜D、4 = CLK、5 = /CLR、6 = /LOAD、7 = ENP、8 = ENT。出力 bit 0〜3 = QA〜QD、4 = RCO
    if (variant == 4u) {
        var q = qv & 15u;
        let clk = (inb >> 4u) & 1u; let ent = (inb >> 8u) & 1u;
        if (((inb >> 5u) & 1u) == 0u) { q = 0u; }
        else if (clk == 1u && (icState[X + 1u] & 1u) == 0u && !first) {
            if (((inb >> 6u) & 1u) == 0u) { q = inb & 15u; }
            else if (((inb >> 7u) & 1u) == 1u && ent == 1u) { q = (q + 1u) & 15u; }
        }
        icState[X + 1u] = clk;
        icState[X] = q;
        return vec2<u32>(q | select(0u, 16u, ent == 1u && q == 15u), 0xffu);
    }
    let le = (inb >> 8u) & 1u;
    if (variant == 2u) { qv = inb & 0xffu; }
    else if (variant == 1u) {
        if (le == 1u && icState[X + 1u] == 0u && !first) { qv = inb & 0xffu; }
        icState[X + 1u] = le;
    }
    else if (le == 1u) { qv = inb & 0xffu; }
    icState[X] = qv;
    return vec2<u32>(qv, select(0xffu, 0u, ((inb >> 9u) & 3u) != 0u));
}
// <dev>
${DEVS.wgsl}
// </dev>
// <seq>
fn icRom(lutStart: u32, mask: u32, inb: u32) -> vec2<u32> {
    return vec2<u32>(icDef[lutStart + (inb & 0x7fffu & mask)], select(0u, 0xffu, ((inb >> 15u) & 3u) == 0u));
}
fn icRam(X: u32, mask: u32, inb: u32) -> vec2<u32> {
    let a = X + (inb & 0x7fffu & mask);
    let ce = ((inb >> 15u) & 1u) == 0u;
    let oe = ((inb >> 16u) & 1u) == 0u;
    let we = ((inb >> 17u) & 1u) == 0u;
    if (ce && we) { icState[a] = (inb >> 18u) & 0xffu; }
    return vec2<u32>(icState[a], select(0u, 0xffu, ce && oe && !we));
}
fn icOsc(X: u32, half: f32, first: bool) -> vec2<u32> {
    var ph = bitcast<f32>(icState[X]);
    var lv = icState[X + 1u];
    if (first && (lv & 0x80000000u) == 0u) { ph = 0.0; lv = 0u; }      // 最上位ビット = 引き継いだ位相（消さない）
    lv &= 1u;
    ph += T.dt;
    if (ph >= half) { ph = min(ph - half, half); lv ^= 1u; }
    icState[X] = bitcast<u32>(ph);
    icState[X + 1u] = lv;
    return vec2<u32>(lv, 1u);
}
// <z80>
// Z80。命令は sim/z80.js に定義があり、ここには「マシンサイクルが終わるたびに次のサイクルを決める」段の機械として組み込まれる。
// 状態（X から）: 0〜7 = レジスタ B C D E H L F A、8 = PC、9 = 引き継ぎの印、10 = 命令コード、11 = 今のマシンサイクル、12 = サイクルの中の半周期の番号（0 = T1 の立ち上がり）、
//   13 = 命令の中の段（0xffff = 命令コードを読んでいる）、14 = アドレス、15 = 出すデータ、16 = 読んだデータ、17 = WZ（作業用）、18 = 前の刻みの CLK、19 = HALT 中、20 = 命令の種類、
//   21 = 空きサイクルの T ステート数、22 = 実行し終えた命令の数、23 = 実行中の命令の番地、24〜87 = 実行の記録（輪になった 64 個。番地 | A << 16 | B << 24。A と B は実行後の値）、
//   88 = SP、89 = IX、90 = IY、91 / 92 = 裏レジスタ、93 = I（と R の最上位ビット << 8）、94 = R、95 = 割り込みの状態（bit 0 IFF1、1 IFF2、2〜3 IM、4 EI の直後）、96 = IX / IY の前置、97 = TT（作業用）
// マシンサイクル: 0 = M1（命令の読み出し、4T）、1 = メモリ読み（3T）、2 = メモリ書き（3T）、3 = I/O 読み（4T）、4 = I/O 書き（4T）、
//   5 = バスを使わない T ステート、6 = リセット中、7 = 割り込みの受け付け（7T）
// 制御線の上げ下げ（半周期の番号 h）: M1: /M1 0〜3、/MREQ と /RD 1〜3、データの取り込み 4、/RFSH 4〜7、/MREQ 5〜6
//   メモリ読み: /MREQ /RD 1〜4、取り込み 5    メモリ書き: /MREQ 1〜4、/WR 3〜4、データ 1〜5
//   I/O: /IORQ と /RD（/WR）2〜6、読みの取り込み 7、書きのデータ 1〜7    割り込みの受け付け: /M1 0〜9、/IORQ 5〜9、取り込み 10、/RFSH 10〜13
${Z80DEF.wgslCore}
fn icZ80(X: u32, lutStart: u32, inb: u32, first: bool) -> vec2<u32> {
    var cyc = icState[X + 11u]; var h = icState[X + 12u]; var step = icState[X + 13u]; var addr = icState[X + 14u]; var dout = icState[X + 15u];
    var din = icState[X + 16u]; var prev = icState[X + 18u]; var halt = icState[X + 19u]; var idle = icState[X + 21u];
    let clk = inb & 1u;
    let dbus = (inb >> 8u) & 0xffu;
    // 9 番に印があれば、引き継いだ状態から始める（手続き単位の版からの引き継ぎ。リセット明けの形で、次の立ち上がりから PC の命令を読む）
    if (first && icState[X + 9u] == 0x57415246u) { icState[X + 9u] = 0u; }
    else if (first) {
        for (var i = 0u; i < 8u; i++) { icState[X + i] = 0u; }
        icState[X + 6u] = 0xffu; icState[X + 7u] = 0xffu;       // AF と SP は FFFFh（実物と同じ）
        icState[X + 8u] = 0u; icState[X + 10u] = 0u; icState[X + 17u] = 0u; icState[X + 20u] = 0u; icState[X + 22u] = 0u; icState[X + 23u] = 0u;
        icState[X + 88u] = 0xffffu; icState[X + 89u] = 0u; icState[X + 90u] = 0u; icState[X + 91u] = 0u; icState[X + 92u] = 0u;
        icState[X + 93u] = 0u; icState[X + 94u] = 0u; icState[X + 95u] = 0u; icState[X + 96u] = 0u; icState[X + 97u] = 0u;
        cyc = 6u; h = 0u; step = 0u; addr = 0u; dout = 0u; din = 0u; prev = clk; halt = 0u; idle = 1u;
    }
    if (clk != prev) {
        prev = clk;
        let rising = clk == 1u;
        if (rising && ((inb >> 1u) & 1u) == 0u) {                                                       // /RESET
            cyc = 6u; h = 0u; addr = 0u; halt = 0u;
            icState[X + 8u] = 0u; icState[X + 6u] = 0xffu; icState[X + 7u] = 0xffu; icState[X + 88u] = 0xffffu;
            icState[X + 93u] = 0u; icState[X + 94u] = 0u; icState[X + 95u] = 0u; icState[X + 96u] = 0u;
        }
        else if (cyc == 6u) {
            if (rising) {                                                                               // リセットが明けた: PC の番地から読む
                let pc0 = icState[X + 8u];
                cyc = 0u; h = 0u; addr = pc0; step = 0xffffu;
                icState[X + 23u] = pc0; icState[X + 8u] = (pc0 + 1u) & 0xffffu;
            }
        } else {
            h++;
            if ((cyc == 0u && h == 4u) || (cyc == 1u && h == 5u) || (cyc == 3u && h == 7u) || (cyc == 7u && h == 10u)) { din = dbus; }
            var len = 6u;
            if (cyc == 0u || cyc == 3u || cyc == 4u) { len = 8u; }
            if (cyc == 5u) { len = 2u * idle; }
            if (cyc == 7u) { len = 14u; }
            if (h >= len) {
                // マシンサイクルが終わった。レジスタを手元に写し、命令の種類と段から、次のサイクルを決める
                rlo = icState[X] | (icState[X + 1u] << 8u) | (icState[X + 2u] << 16u) | (icState[X + 3u] << 24u);
                rhi = icState[X + 4u] | (icState[X + 5u] << 8u) | (icState[X + 6u] << 16u) | (icState[X + 7u] << 24u);
                alo = icState[X + 91u]; ahi = icState[X + 92u];
                PC = icState[X + 8u]; SP = icState[X + 88u]; IX = icState[X + 89u]; IY = icState[X + 90u]; WZ = icState[X + 17u]; TT = icState[X + 97u];
                RI = icState[X + 93u]; RR = icState[X + 94u]; IFF = icState[X + 95u]; IDX = icState[X + 96u]; OP = icState[X + 10u]; HALT = halt; DIN = din;
                var cls = icState[X + 20u]; var nlog = icState[X + 22u]; var ipc = icState[X + 23u];
                var NXC = 0u; var NXA = 0u; var NXD = 0u; var NXI = 1u;
                var done = false;
                let wasHalt = HALT;
                if (step == 0xffffu) { OP = DIN; cls = icDef[lutStart + OP]; step = icDef[lutStart + 1024u + cls]; IDX = 0u; IFF = IFF & 0xfu; RR += 1u; }
                var gi = step; var run = true;
                for (var g = 0u; g < 200u && run; g++) {
                    let y = (OP >> 3u) & 7u; let z = OP & 7u; let p = y >> 1u;
                    switch gi {
${Z80DEF.tickCases('lutStart')}
                        default {
                            // 命令が 1 つ終わった: 記録に足す（HALT で止まっている間は足さない）。/INT が Low で、割り込みが許されていれば受け付ける
                            if (cls != ${Z80DEF.CLS.INT}u) {
                                if (wasHalt == 0u) { icState[X + 24u + (nlog & 63u)] = ipc | (A() << 16u) | (R8(0u) << 24u); nlog++; }
                                if (((inb >> 3u) & 1u) == 0u && (IFF & 0x11u) == 1u) { cls = ${Z80DEF.CLS.INT}u; gi = ${Z80DEF.tickEntry('INT')}u; }
                                else { done = true; run = false; }
                            } else { done = true; run = false; }
                        }
                    }
                }
                h = 0u;
                if (done) { cyc = 0u; addr = PC; ipc = PC; PC = (PC + 1u) & 0xffffu; step = 0xffffu; }       // 次の命令（M1）
                else { cyc = NXC; if (NXC == 5u) { idle = NXI; } else { addr = NXA; dout = NXD; } }
                halt = HALT;
                for (var r = 0u; r < 8u; r++) { icState[X + r] = R8(r); }
                icState[X + 8u] = PC; icState[X + 88u] = SP; icState[X + 89u] = IX; icState[X + 90u] = IY; icState[X + 17u] = WZ; icState[X + 97u] = TT;
                icState[X + 91u] = alo; icState[X + 92u] = ahi; icState[X + 93u] = RI; icState[X + 94u] = RR; icState[X + 95u] = IFF; icState[X + 96u] = IDX;
                icState[X + 10u] = OP; icState[X + 20u] = cls; icState[X + 22u] = nlog; icState[X + 23u] = ipc;
            }
        }
    }
    icState[X + 11u] = cyc; icState[X + 12u] = h; icState[X + 13u] = step; icState[X + 14u] = addr; icState[X + 15u] = dout;
    icState[X + 16u] = din; icState[X + 18u] = prev; icState[X + 19u] = halt; icState[X + 21u] = idle;
    // 足に出す値（1 = High）。制御線: bit 0 /M1、1 /MREQ、2 /IORQ、3 /RD、4 /WR、5 /RFSH、6 /HALT、7 /BUSACK
    var ctl = 0xffu;
    var den = false;
    if (cyc == 0u) {
        if (h < 4u) { ctl &= ~1u; } else { ctl &= ~32u; }
        if ((h >= 1u && h <= 3u) || (h >= 5u && h <= 6u)) { ctl &= ~2u; }
        if (h >= 1u && h <= 3u) { ctl &= ~8u; }
    } else if (cyc == 1u) {
        if (h >= 1u && h <= 4u) { ctl &= ~10u; }
    } else if (cyc == 2u) {
        if (h >= 1u && h <= 4u) { ctl &= ~2u; }
        if (h >= 3u && h <= 4u) { ctl &= ~16u; }
        den = h >= 1u;
    } else if (cyc == 3u) {
        if (h >= 2u && h <= 6u) { ctl &= ~12u; }
    } else if (cyc == 4u) {
        if (h >= 2u && h <= 6u) { ctl &= ~20u; }
        den = h >= 1u;
    } else if (cyc == 7u) {
        if (h < 10u) { ctl &= ~1u; } else { ctl &= ~32u; }
        if (h >= 5u && h <= 9u) { ctl &= ~4u; }
        if (h >= 11u && h <= 12u) { ctl &= ~2u; }
    }
    if (halt == 1u) { ctl &= ~64u; }
    return vec2<u32>(addr | (dout << 16u) | (ctl << 24u), select(0xff00ffffu, 0xffffffffu, den));
}
// </z80>
// <i88>
// 8088。命令と、足を動かす関数は sim/i8088.js にある
${I88DEF ? I88DEF.wgslTick() : ''}
// </i88>
// <avr>
var<private> avPin: array<u32, 6>;                // A0〜A5 の足の接点
var<private> avPull: u32;                         // プルアップの入っている足
fn av_adcVal(ch: u32) -> u32 { return adcOf(0u, ch); }
${AVRDEF ? AVRDEF.wgslTick() : 'fn icAvr(X: u32, lutStart: u32, inb: u32, first: bool, dt: f32) -> vec2<u32> { return vec2<u32>(0u); }'}
fn adcOf(par: u32, ch: u32) -> u32 {              // ADC の値: 足の電圧 ÷ 電源の電圧。8 = 温度、14 = 内部の 1.1 V、15 = GND
    if (ch == 14u) { return 225u; }
    if (ch == 8u) { return 352u; }
    if (ch > 5u) { return 0u; }
    return u32(clamp(floor(V(avPin[ch]) / 5.0 * 1024.0), 0.0, 1023.0));
}
// </avr>

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let ic = gid.x;
    if (ic >= ${NI}u) { return; }
    let h = 8u * ic;
    let pinStart = icDef[h];
    let nPins = icDef[h + 1u];
    let lutStart = icDef[h + 2u];
    let st = icDef[h + 3u];
    let par = icDef[h + 4u];
    let first = icState[st] == 0u;
    // 電源と GND の端子の電圧（少しならして使う）
    var refV = bitcast<f32>(icState[st + 1u]);
    var refG = bitcast<f32>(icState[st + 2u]);
    let a = select(min(1.0, T.dt / P(par, 14u)), 1.0, first);
    refV += a * (V(icDef[h + 5u]) - refV);
    refG += a * (V(icDef[h + 6u]) - refG);
    ${dbg.includes('fixref') ? 'refV = 5.0 * T.scale; refG = 0.0;' : ''}
    let supply = refV - refG;
    let k = clamp((supply - P(par, 12u)) / P(par, 13u), 0.0, 1.0);      // 出力の強さ（電源が足りないと弱くなる）

    // 入力を 0 / 1 にする。しきい値の近くでは前の値のまま。つながっていない入力は 1
    let vthNow = select(P(par, 2u), P(par, 23u) * supply, P(par, 23u) > 0.0);
    var inBits = icState[st + 3u];
    for (var p = 0u; p < nPins; p++) {
        let o = pinStart + 4u * p;
        if (icDef[o + 1u] != 0u && icDef[o + 1u] != 4u) { continue; }
        let b = select(icDef[o + 2u], icDef[o + 2u] >> 8u, icDef[o + 1u] == 4u);
        var bit = 1u;
        if (icDef[o] != NONE) {
            let v = V(icDef[o]) - refG;
            bit = (inBits >> b) & 1u;
            if (first) { bit = u32(v > vthNow); }
            if (v > vthNow + P(par, 3u)) { bit = 1u; }
            if (v < vthNow - P(par, 3u)) { bit = 0u; }
        }
        inBits = (inBits & ~(1u << b)) | (bit << b);
    }
    // 出したい出力と、出力を有効にする足（3 状態）を、IC の種類ごとに決める
    let kind = icDef[par + 18u];
    let X = icDef[par + 19u];
    var res = vec2<u32>(0u, 0xffffffffu);
    if (kind == 0u) { res.x = icDef[lutStart + inBits]; }
    else if (kind == 1u) { res = icLatch(X, lutStart, inBits, first); }
    else if (kind == 2u) { res = icRom(lutStart, icDef[par + 20u], inBits); }
    else if (kind == 3u) { res = icRam(X, icDef[par + 20u], inBits); }
    else if (kind == 4u) { res = icOsc(X, P(par, 21u), first); }
    // <z80>
    else if (kind == 5u) { res = icZ80(X, lutStart, inBits, first); }
    // </z80>
    // <dev>
    else if (kind == 6u) { res = icFifo(X, inBits, first); }
    else if (kind == 7u) { res = icSd(X, lutStart, inBits); }
    else if (kind == 8u) { res = icXcv(inBits); }
    else if (kind == 9u) { res = icCf(X, lutStart, inBits, first, T.dt); }
    else if (kind == 10u) { res = icBusm(X, lutStart, inBits, first); }
    else if (kind == 12u) { res = icRamL(X, inBits); }
    else if (kind == 13u) { res = icPor(X, inBits, P(par, 21u), first, T.dt, icDef[lutStart]); }
    // </dev>
    // <i88>
    else if (kind == 11u) { res = icI88(X, lutStart, inBits, first); }
    // </i88>
    // <avr>
    else if (kind == 14u) {
        for (var p = 0u; p < nPins; p++) { let o = pinStart + 4u * p; if (icDef[o + 1u] == 4u) { let b = icDef[o + 2u] >> 8u; if (b >= 8u && b < 14u) { avPin[b - 8u] = icDef[o]; } } }
        res = icAvr(X, lutStart, inBits, first, T.dt);
        avPull = icState[X + 38u];
    }
    // </avr>
    else if (kind == 15u) { res = icSeq(X, icDef[lutStart], inBits, first); }
    if (P(par, 22u) > 0.5) { res.y &= ~res.x; res.x = 0u; }      // オープンコレクタ: Low だけを出す

    var outBits = icState[st + 4u];
    var enBits = icState[st + 5u];
    var iUp = 0.0;      // 電源端子から入って、端子から押し出した電流の合計 [mA]
    var iDn = 0.0;      // 端子から引き込んで、GND 端子へ出す電流の合計
    var icc = 0.0;
    for (var p = 0u; p < nPins; p++) {
        let o = pinStart + 4u * p;
        let role = icDef[o + 1u];
        if (role == 2u || role == 3u) { continue; }
        let b = icDef[o + 2u] & 0xffu;
        var gUp = 0.0; var vUp = 0.0; var gDn = 0.0; var vDn = 0.0;
        let clampG = P(par, 17u);
        var driving = false;
        if (role != 0u) {
            // 出力が切れている足（3 状態）の「出したい値」は今の値のままにする（有効になった瞬間の値から始める）
            let wen = (res.y >> b) & 1u;
            var cur = (outBits >> b) & 1u;
            var curEn = (enBits >> b) & 1u;
            let want = select(cur, (res.x >> b) & 1u, wen == 1u);
            var cnt = bitcast<f32>(icState[st + 6u + 4u * b]);
            var s = bitcast<f32>(icState[st + 7u + 4u * b]);
            var jit = bitcast<f32>(icState[st + 8u + 4u * b]);
            var since = bitcast<f32>(icState[st + 9u + 4u * b]) + T.dt;
            if (first) { since = 1e6; }
            if (first) { cur = want; curEn = wen; s = f32(cur); cnt = 0.0; }
            // 伝搬遅延: 真理値表の答えが今の出力と違う状態が tpd 続いたら切り替える（それより短いパルスは通らない）。
            // 遅延は出力ごとに ±4.5 % ずらす（部品のばらつき）。切り替えのたびのゆらぎは ±2 %。
            // ただし、前の切り替えから遅延の 2.5 倍も経たないうちにまた切り替わろうとしているとき（= 最高の速さで行ったり来たりしている）は、
            // その回の遅延を 0〜+100 % の乱数で延ばす。たすき掛けのラッチは、遅延がそろっていると電源投入のあと同時に切り替わり続ける
            // （数十回、数百 ns）。実物はわずかな差が広がってすぐどちらかに倒れるので、それを乱数で代用する
            if (want == cur && wen == curEn) { cnt = 0.0; }
            else {
                if (cnt == 0.0) {
                    let rnd = fract(sin(f32(icState[st] % 8192u) * 12.9898 + f32(ic * 17u + b * 31u)) * 43758.5453);
                    jit = select((rnd - 0.5) * 0.04, rnd, since < 2.5 * P(par, 0u));
                }
                cnt += T.dt;
                let mis = (f32((u32(P(par, 15u)) * 5u + b * 3u) % 7u) - 3.0) * 0.015;
                if (cnt >= P(par, 0u) * (1.0 + mis + jit)) { cur = want; curEn = wen; cnt = 0.0; since = 0.0; }
            }
            let ds = T.dt / P(par, 1u);
            s += clamp(f32(cur) - s, -ds, ds);
            outBits = (outBits & ~(1u << b)) | (cur << b);
            enBits = (enBits & ~(1u << b)) | (curEn << b);
            icState[st + 6u + 4u * b] = bitcast<u32>(cnt);
            icState[st + 7u + 4u * b] = bitcast<u32>(s);
            icState[st + 8u + 4u * b] = bitcast<u32>(jit);
            icState[st + 9u + 4u * b] = bitcast<u32>(min(since, 1e6));
            driving = curEn == 1u;
            if (driving) {
                gUp = P(par, 4u) * k * s; vUp = refV - P(par, 5u);
                gDn = P(par, 6u) * k * (1.0 - s); vDn = refG + P(par, 7u);
                if (P(par, 16u) > 0.5) { gUp = -gUp; gDn = -gDn; }      // CMOS: 両方向に流れる（電源より上へ振れた電圧を引き戻す）
                icc += mix(P(par, 11u), P(par, 10u), s);
            }
        }
        if (!driving && role != 1u) {       // 入力の足、または出力を切っている兼用の足
            if (clampG > 0.0) { gUp = clampG; vUp = refG - 0.5; gDn = clampG; vDn = refV + 0.5; }     // CMOS: 保護ダイオード
            else { gUp = P(par, 8u) * k; vUp = refG + P(par, 9u); }                                   // TTL: Low のとき電流が流れ出す
            // <avr>
            if (kind == 14u && role == 4u && ((avPull >> (icDef[o + 2u] >> 8u)) & 1u) == 1u) { gUp = -k / 35.0; vUp = refV; }      // 内蔵のプルアップ（35 kΩ）
            // </avr>
        }
        let pe = icDef[o + 3u];
        if (pe != NONE) {
            // 端子を実際に流れた電流 = 前の刻みに接点を解いたときの定数（部品の表に残っている）と、その結果の電圧から出す。
            // 新しい定数で見積もると、GND 端子の電圧のゆれが「引き込む電流の変化」に化けて電源端子へ戻り、粗い刻みで発振する
            // 入力の保護ダイオードの電流は数えない（電源端子の電流にはほとんど効かない）
            if (!first && !(role == 0u && clampG > 0.0)) {
                let old = bitcast<vec4<f32>>(part[2u * pe + 1u]);
                let v = V(icDef[o]);
                if (old.x < 0.0 || v < old.y) { iUp += abs(old.x) * (old.y - v); }
                if (old.z < 0.0 || v > old.w) { iDn += abs(old.z) * (v - old.w); }
            }
            part[2u * pe].w = bitcast<u32>(0.0);
            part[2u * pe + 1u] = bitcast<vec4<u32>>(vec4<f32>(gUp, vUp, gDn, vDn));
        }
    }
    // 電源端子は「自己消費 + 押し出した分」を接点から吸い、GND 端子は「自己消費 + 引き込んだ分」を接点へ出す。
    // 自己消費は電源端子では抵抗（電源電圧に比例）として式に入れる。一定の電流にすると、電源の配線の共振を止めるものが何もなくなる
    let gcc = icc / 5.0;
    for (var p = 0u; p < nPins; p++) {
        let o = pinStart + 4u * p;
        let role = icDef[o + 1u];
        let pe = icDef[o + 3u];
        if ((role != 2u && role != 3u) || pe == NONE) { continue; }
        if (role == 2u) {
            part[2u * pe + 1u] = bitcast<vec4<u32>>(vec4<f32>(0.0, 0.0, gcc, refG));
            part[2u * pe].w = bitcast<u32>(${dbg.includes('nosupply') ? '0.0' : 'iUp'});
        } else {
            part[2u * pe + 1u] = vec4<u32>(0u);
            part[2u * pe].w = bitcast<u32>(${dbg.includes('nosupply') ? '0.0' : '-(gcc * max(0.0, supply) + iDn)'});
        }
    }
    icState[st] = max(1u, icState[st] + 1u);
    icState[st + 1u] = bitcast<u32>(refV);
    icState[st + 2u] = bitcast<u32>(refG);
    icState[st + 3u] = inBits;
    icState[st + 4u] = outBits;
    icState[st + 5u] = enBits;
}
`;

    // IC のパスを作る。vqBuf = 接点の電圧（wave）/ 電荷（lumped）。返り値の run(pass) を、刻みごとに接点のパスの前に呼ぶ
    // initState = 前のエンジンから引き継ぐ IC の状態（read() で読んだもの。長さが合うときだけ使う）。
    // 刻みを変えてエンジンを作り直すとき、Z80 のレジスタや RAM の中身、ラッチの値を持ち越すため
    async function createIcPass(device, f, mode, WG, tickLayout, vqBuf, nodeBuf, partBuf, dbg = '', initState = null) {
        const { NI, def, stateLen } = f.ic;
        const state0 = new Uint32Array(stateLen);
        if (initState && initState.length === stateLen) state0.set(initState); else f.ic.applyInit(state0);
        // full = false なら、毎コマ見る所（hotLen 語。SD カードの中身の手前）だけ読む
        const read = async (full = false) => {
            const len = full ? stateLen : f.ic.hotLen;
            const rb = device.createBuffer({ size: Math.max(16, len * 4), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            const enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(stateBuf, 0, rb, 0, len * 4);
            device.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ);
            const out = new Uint32Array(rb.getMappedRange().slice(0, len * 4));
            rb.unmap(); rb.destroy();
            return out;
        };
        const mk = (data, usage) => { const b = device.createBuffer({ size: Math.max(16, data.byteLength), usage, mappedAtCreation: true }); new Uint32Array(b.getMappedRange(0, data.byteLength)).set(data); b.unmap(); return b; };
        const defBuf = mk(def, GPUBufferUsage.STORAGE), stateBuf = mk(state0, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
        const layout = device.createBindGroupLayout({ entries: [0, 0, 1, 0, 1].map((t, i) => (
            { binding: i, visibility: GPUShaderStage.COMPUTE, buffer: { type: t ? 'storage' : 'read-only-storage' } })) });
        const group = device.createBindGroup({ layout, entries: [vqBuf, nodeBuf, partBuf, defBuf, stateBuf].map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const pipeline = await device.createComputePipelineAsync({
            layout: device.createPipelineLayout({ bindGroupLayouts: [tickLayout, layout] }),
            compute: { module: await compile(device, onlyKinds(wgslIc(WG, NI, mode, dbg), f.ic.ext), 'ic'), entryPoint: 'main' } });
        const groups = Math.ceil(NI / WG);
        return { buffers: [defBuf, stateBuf], read, write: (off, data) => device.queue.writeBuffer(stateBuf, off * 4, data), run(pass) { pass.setPipeline(pipeline); pass.setBindGroup(1, group); pass.dispatchWorkgroups(groups); } };
    }

    // 同じ回路を M 組並べた合成回路（規模の計測用）。組どうしはつながっていない
    function tile(f, M) {
        const rep = (src, Ctor, add) => {
            const out = new Ctor(src.length * M);
            for (let m = 0; m < M; m++) {
                const o = m * src.length;
                if (add) for (let i = 0; i < src.length; i++) out[o + i] = src[i] + add(m, i);
                else out.set(src, o);
            }
            return out;
        };
        const node = (m) => m * f.N;
        return {
            N: f.N * M, EL: f.EL * M, EP: f.EP * M, inputs: f.inputs * M, riseNs: f.riseNs, copies: M, base: f,
            nodeC: rep(f.nodeC, Float32Array), nodeFixed: rep(f.nodeFixed, Float32Array),
            lineFrom: rep(f.lineFrom, Uint32Array, node), lineTo: rep(f.lineTo, Uint32Array, node),
            lineL: rep(f.lineL, Float32Array), lineR: rep(f.lineR, Float32Array),
            partType: rep(f.partType, Uint32Array),
            partA: rep(f.partA, Uint32Array, node), partB: rep(f.partB, Uint32Array, node),
            partG: rep(f.partG, Uint32Array, (m, i) => f.partType[i] === TYPE.NMOS ? m * f.N : f.partType[i] === TYPE.SWITCH ? m * f.inputs : 0),
            partP0: rep(f.partP0, Float32Array), partP1: rep(f.partP1, Float32Array),
        };
    }

    // クラスタ分け。返り値の cl は GPU に渡す表:
    //   [4c..4c+3] = クラスタ c の (ノード一覧の位置, ノード数, 部品一覧の位置, 部品数)
    //   ノード一覧 = ノード番号、部品一覧 = (部品番号, クラスタ内の番号 a | b << 8 | g << 16) の 2 個組
    function buildClusters(f, K) {
        const N = f.N, EP = f.EP;
        const parent = new Int32Array(N);
        for (let i = 0; i < N; i++) parent[i] = i;
        const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
        const floating = (n) => f.nodeC[n] > 0;
        const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
        const anchor = new Int32Array(EP).fill(-1);     // 部品を持つクラスタを決めるための浮きノード
        for (let p = 0; p < EP; p++) {
            const a = f.partA[p], b = f.partB[p];
            const fa = floating(a), fb = floating(b);
            if (fa && fb) union(a, b);
            if (fa || fb) {
                anchor[p] = fa ? a : b;
                if (hasGate(f.partType[p]) && floating(f.partG[p])) union(anchor[p], f.partG[p]);
                if (hasD(f.partType[p]) && floating(f.partD[p])) union(anchor[p], f.partD[p]);
            }
        }
        // 部品のあるクラスタを先に並べる（同じワークグループの仕事の重さをそろえる）
        const id = new Int32Array(N).fill(-1);
        let NC = 0;
        for (let p = 0; p < EP; p++) if (anchor[p] >= 0) { const r = find(anchor[p]); if (id[r] < 0) id[r] = NC++; }
        const withParts = NC;
        let floatCount = 0;
        for (let n = 0; n < N; n++) if (floating(n)) { floatCount++; const r = find(n); if (id[r] < 0) id[r] = NC++; }

        const nodeCount = new Uint32Array(NC), elemCount = new Uint32Array(NC);
        for (let n = 0; n < N; n++) if (floating(n)) nodeCount[id[find(n)]]++;
        let owned = 0;
        for (let p = 0; p < EP; p++) if (anchor[p] >= 0) { elemCount[id[find(anchor[p])]]++; owned++; }
        let maxNodes = 0;
        for (let c = 0; c < NC; c++) maxNodes = Math.max(maxNodes, nodeCount[c]);
        if (maxNodes > K) throw new Error(`クラスタが大きすぎます（${maxNodes} ノード > 上限 ${K}）。分割は未実装`);

        const cl = new Uint32Array(4 * NC + floatCount + 2 * owned);
        let pos = 4 * NC;
        for (let c = 0; c < NC; c++) { cl[4 * c] = pos; pos += nodeCount[c]; }
        for (let c = 0; c < NC; c++) { cl[4 * c + 2] = pos; pos += 2 * elemCount[c]; }
        const local = new Uint8Array(N).fill(FIXED);
        for (let n = 0; n < N; n++) if (floating(n)) {
            const c = id[find(n)];
            local[n] = cl[4 * c + 1];
            cl[cl[4 * c] + cl[4 * c + 1]++] = n;
        }
        for (let p = 0; p < EP; p++) if (anchor[p] >= 0) {
            const c = id[find(anchor[p])];
            const g = hasGate(f.partType[p]) ? local[f.partG[p]] : FIXED;
            const d = hasD(f.partType[p]) ? local[f.partD[p]] : FIXED;
            const at = cl[4 * c + 2] + 2 * cl[4 * c + 3]++;
            cl[at] = p;
            cl[at + 1] = (local[f.partA[p]] | (local[f.partB[p]] << 8) | (g << 16) | (d << 24)) >>> 0;
        }
        return { cl, NC, withParts, maxNodes };
    }

    // ノードごとの配線の一覧: [0..N] = 開始位置、以降 ±(配線番号 + 1)（+ は流入）
    function buildLineAdj(f) {
        const N = f.N, EL = f.EL;
        const adj = new Int32Array(N + 1 + 2 * EL);
        const deg = new Uint32Array(N);
        for (let e = 0; e < EL; e++) { deg[f.lineFrom[e]]++; deg[f.lineTo[e]]++; }
        let pos = N + 1;
        for (let n = 0; n < N; n++) { adj[n] = pos; pos += deg[n]; }
        adj[N] = pos;
        deg.fill(0);
        for (let e = 0; e < EL; e++) {
            adj[adj[f.lineFrom[e]] + deg[f.lineFrom[e]]++] = -(e + 1);
            adj[adj[f.lineTo[e]] + deg[f.lineTo[e]]++] = e + 1;
        }
        return adj;
    }

    const wgslCommon = (WG) => /* wgsl */ `
struct Tick {
    nodeCount: u32, lineCount: u32, clusterCount: u32, partCount: u32,
    tickInBatch: u32, batchCap: u32, maxIt: u32, tick: u32,
    dt: f32, scale: f32, stepTol: f32, maxStep: f32,
}
@group(0) @binding(0) var<uniform> T: Tick;
const ROWW = ${ROW_GROUPS * WG}u;
`;

    const wgslLines = (WG) => wgslCommon(WG) + /* wgsl */ `
@group(1) @binding(0) var<storage, read> q: array<f32>;                 // ノードの電荷 [pC]
@group(1) @binding(1) var<storage, read> nodeInfo: array<vec4<f32>>;    // (容量 [pF]（0 なら固定）, 固定電圧, プローブ番号 + 1, -)
@group(1) @binding(2) var<storage, read> lineElem: array<vec4<u32>>;    // (from, to, L [µH], R [kΩ])
@group(1) @binding(3) var<storage, read_write> lineState: array<f32>;   // [0, EL): 電流 [mA]、[EL, 2EL): バッチの間のパケットの合計

fn voltage(n: u32) -> f32 {
    let info = nodeInfo[n];
    if (info.x <= 0.0) { return info.y * T.scale; }
    return q[n] / info.x;
}

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let e = gid.y * ROWW + gid.x;
    if (e >= T.lineCount) { return; }
    let h = lineElem[e];
    let i0 = lineState[e];
    let i = i0 + T.dt / bitcast<f32>(h.z) * (voltage(h.x) - voltage(h.y) - bitcast<f32>(h.w) * i0);
    lineState[e] = i;
    lineState[T.lineCount + e] += i * T.dt;
}
`;

    const wgslPartEval = /* wgsl */ `
struct Cur { i: f32, ga: f32, gb: f32, gg: f32 }

// 部品の a → b の電流 [mA] と、各端子の電圧による微分 [mA/V]
fn partEval(kind: u32, p: vec4<f32>, va: f32, vb: f32, vg: f32, pressed: bool) -> Cur {
    if (kind == 0u || kind == 2u) {                                 // 抵抗、スイッチ
        if (kind == 2u && pressed == (p.y > 0.5)) { return Cur(0.0, 0.0, 0.0, 0.0); }
        let g = 1.0 / p.x;
        return Cur((va - vb) * g, g, -g, 0.0);
    }
    if (kind == 5u) {                                               // IC の端子（p = (gUp, vUp, gDn, vDn)、vb = 一定の電流 i0。g < 0 は両方向の枝）
        var i = vb;
        var g = 0.0;
        if (p.x < 0.0 || va < p.y) { i -= abs(p.x) * (p.y - va); g += abs(p.x); }
        if (p.z < 0.0 || va > p.w) { i += abs(p.z) * (va - p.w); g += abs(p.z); }
        return Cur(i, g, 0.0, 0.0);
    }
    if (kind == 4u) {                                               // LED（p.x = 飽和電流、p.y = n·kT/q）
        let x = (va - vb) / p.y;
        if (x > ${DIODE_XMAX}.0) {
            let g = p.x * exp(${DIODE_XMAX}.0) / p.y;
            return Cur(g * p.y * (1.0 + x - ${DIODE_XMAX}.0), g, -g, 0.0);
        }
        let ex = exp(x);
        let g = p.x * ex / p.y;
        return Cur(p.x * (ex - 1.0), g, -g, 0.0);
    }
    // NMOS（電圧の高い側をドレインとして扱う。p.x = しきい値、p.y = 導通係数）
    let fwd = va >= vb;
    let vhi = max(va, vb);
    let vlo = min(va, vb);
    let vov = vg - vlo - p.x;
    let vds = vhi - vlo;
    if (vov <= 0.0) { return Cur(0.0, 0.0, 0.0, 0.0); }
    var cur = 0.0;
    var dhi = 0.0;
    var dg = 0.0;
    if (vds < vov) { cur = p.y * (vov * vds - 0.5 * vds * vds); dhi = p.y * (vov - vds); dg = p.y * vds; }
    else { cur = 0.5 * p.y * vov * vov; dg = p.y * vov; }
    let dlo = -(dhi + dg);
    if (fwd) { return Cur(cur, dhi, dlo, dg); }
    return Cur(-cur, -dlo, -dhi, -dg);
}

`;

    // アナログの素子（種類 6〜9）の a → b の電流と、4 つの端子の電圧による微分。vg は種類ごとの「決まった電圧」:
    //   6 コンデンサ: 刻みの始めの a − b の電圧（後退オイラー。p.x = 容量 ÷ 刻み）
    //   7 電圧源: 今の刻みの起電力（p.x = 1 ÷ 内部抵抗）
    //   8 オペアンプの入力段: vg = +入力、vd = −入力。中の接点へ gm·Δv を流し込む（頭打ちの電流で tanh にする = スルーレート）、Ro で V− へ逃がす
    //   9 オペアンプの出力段: vg = 中の接点、vb = V+、vd = V−。出力を「中の接点の電圧を電源の内側に収めた値」へ出力抵抗で引く（電流は V+ の端子と出し入れする）
    const wgslPartEvalX = /* wgsl */ `
struct CurX { i: f32, ga: f32, gb: f32, gg: f32, gd: f32 }
fn smax(a: f32, b: f32) -> vec2<f32> {           // なめらかな max（幅 50 mV）と、a による微分
    let d = a - b;
    let r = sqrt(d * d + 0.0025);
    return vec2<f32>(0.5 * (a + b + r), 0.5 * (1.0 + d / r));
}
fn partEvalX(kind: u32, p: vec4<f32>, va: f32, vb: f32, vg: f32, vd: f32) -> CurX {
    if (kind == 6u || kind == 7u) { return CurX(p.x * (va - vb - vg), p.x, -p.x, 0.0, 0.0); }
    if (kind == 10u) {                           // トランジスタ: Is·(exp(±Vbe) − exp(±Vbc))
        let f = partEval(4u, p, p.z * (vg - vb), 0.0, 0.0, false);
        let r = partEval(4u, p, p.z * (vg - va), 0.0, 0.0, false);
        return CurX(p.z * (f.i - r.i), r.ga, -f.ga, f.ga - r.ga, 0.0);
    }
    if (kind == 11u) { let c = partEval(1u, p, -va, -vb, -vg, false); return CurX(-c.i, c.ga, c.gb, c.gg, 0.0); }
    if (kind == 8u) {
        let th = tanh(clamp(p.y * (vg - vd) / p.z, -15.0, 15.0));
        let s = p.y * (1.0 - th * th);
        return CurX(p.x * (va - vb) - p.z * th, p.x, -p.x, -s, s);
    }
    let m1 = smax(vg, vd + p.z);                 // 下の端（V− + 落ち）より上に
    let m2 = smax(-m1.x, p.y - vb);              // 上の端（V+ − 落ち）より下に
    let tgt = -m2.x;
    return CurX(p.x * (va - tgt), p.x, -p.x * (1.0 - m2.y), -p.x * m2.y * m1.y, -p.x * m2.y * (1.0 - m1.y));
}
`;

    const wgslClusters = (WG, K) => wgslCommon(WG) + /* wgsl */ `
@group(1) @binding(0) var<storage, read_write> q: array<f32>;
@group(1) @binding(1) var<storage, read> nodeInfo: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> lineState: array<f32>;
@group(1) @binding(3) var<storage, read> lineAdj: array<i32>;
@group(1) @binding(4) var<storage, read> cl: array<u32>;
@group(1) @binding(5) var<storage, read> part: array<vec4<u32>>;        // 2 個で 1 部品: (種類, a, b, g)、(p0, p1, -, -)
// [0, EP): バッチの間のパケットの合計、[EP, EP + NC): ニュートン法の反復回数の最大、以降: プローブ（番号 × batchCap + 刻み）
@group(1) @binding(6) var<storage, read_write> acc: array<f32>;
@group(1) @binding(7) var<storage, read> inputs: array<u32>;            // 入力（スイッチ）のビット列

const K = ${K}u;
${wgslPartEval}
${wgslPartEvalX}
struct Ends { va: f32, vb: f32, vg: f32, pressed: bool }
fn endV(l: u32, n: u32, v: ptr<function, array<f32, K>>) -> f32 {
    if (l < K) { return (*v)[l]; }
    return nodeInfo[n].y * T.scale;
}
// 部品 1 個の a → b の電流と微分（v = 今の電圧、vs = 刻みの始めの電圧）
fn clusterPart(pe: u32, loc: u32, h: vec4<u32>, p: vec4<f32>, v: ptr<function, array<f32, K>>, vs: ptr<function, array<f32, K>>) -> CurX {
    let la = loc & 0xffu;
    let lb = (loc >> 8u) & 0xffu;
    let lg = (loc >> 16u) & 0xffu;
    let va = endV(la, h.y, v);
    if (h.x >= 6u) {
        let vb = endV(lb, h.z, v);
        var vg = 0.0;
        var vd = 0.0;
        if (h.x == 6u) { vg = endV(la, h.y, vs) - endV(lb, h.z, vs); }
        else if (h.x == 7u) {
            // 起電力 = 直流 + 振幅 · sin(2π · 周波数 · 時刻)。p.w = 1 刻みに進む周期の数。刻みの番号を上下に分けて、f32 の丸めで時刻が揺れないようにする
            let ph = fract(fract(f32(T.tick >> 12u) * (p.w * 4096.0)) + f32(T.tick & 4095u) * p.w);
            vg = p.y + p.z * sin(6.2831853 * ph);
        } else {
            vg = endV(lg, h.w, v);
            vd = endV(loc >> 24u, part[2u * pe + 1u].w, v);
        }
        return partEvalX(h.x, p, va, vb, vg, vd);
    }
    var en = Ends(va, 0.0, 0.0, false);
    if (lb < K) { en.vb = (*v)[lb]; } else { en.vb = nodeInfo[h.z].y * T.scale; }
    if (h.x == 1u) { en.vg = endV(lg, h.w, v); }
    if (h.x == 2u) { en.pressed = ((inputs[h.w >> 5u] >> (h.w & 31u)) & 1u) == 1u; }
    if (h.x == 5u) { en.vb = bitcast<f32>(h.w); }
    let c = partEval(h.x, p, en.va, en.vb, en.vg, en.pressed);
    return CurX(c.i, c.ga, c.gb, c.gg, 0.0);
}

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let c = gid.y * ROWW + gid.x;
    if (c >= T.clusterCount) { return; }
    let ns = cl[4u * c];
    let n = cl[4u * c + 1u];
    let es = cl[4u * c + 2u];
    let ne = cl[4u * c + 3u];
    let probeBase = T.partCount + T.clusterCount;

    var node: array<u32, K>;
    var cap: array<f32, K>;
    var slot: array<u32, K>;
    var q0: array<f32, K>;
    var v0: array<f32, K>;
    var v: array<f32, K>;
    var vs: array<f32, K>;      // 刻みの始めの電圧（コンデンサが使う）
    // 配線のパケットを足す
    for (var i = 0u; i < n; i++) {
        let nd = cl[ns + i];
        let info = nodeInfo[nd];
        var s = 0.0;
        for (var k = u32(lineAdj[nd]); k < u32(lineAdj[nd + 1u]); k++) {
            let a = lineAdj[k];
            let d = lineState[u32(abs(a) - 1)] * T.dt;
            if (a > 0) { s += d; } else { s -= d; }
        }
        node[i] = nd; cap[i] = info.x; slot[i] = u32(info.z);
        let qp = q[nd];
        q0[i] = qp + s;
        v0[i] = q0[i] / info.x;
        // 初期値は前の刻みの終わりの電圧。強い部品（導通した LED、押したスイッチ）が電圧を押さえているノードでは、
        // 配線のパケットを足した電圧 v0 は解から大きく外れるが、前の刻みの電圧は解のすぐ近くにある
        v[i] = qp / info.x;
        vs[i] = v[i];
    }
    if (ne == 0u) {                 // 部品のないノード
        q[node[0]] = q0[0];
        if (slot[0] > 0u) { acc[probeBase + (slot[0] - 1u) * T.batchCap + T.tickInBatch] = v0[0]; }
        return;
    }

    // ニュートン法: F_i = C_i·(v_i − v0_i) + dt·Σ 流出電流 = 0
    var J: array<f32, ${K * K}>;
    var F: array<f32, K>;
    var it = 0u;
    loop {
        for (var i = 0u; i < n; i++) {
            F[i] = cap[i] * (v[i] - v0[i]);
            for (var j = 0u; j < n; j++) { J[i * K + j] = 0.0; }
            J[i * K + i] = cap[i];
        }
        for (var k = 0u; k < ne; k++) {
            let pe = cl[es + 2u * k];
            let loc = cl[es + 2u * k + 1u];
            let la = loc & 0xffu;
            let lb = (loc >> 8u) & 0xffu;
            let lg = (loc >> 16u) & 0xffu;
            let ld = loc >> 24u;
            let h = part[2u * pe];
            let p = bitcast<vec4<f32>>(part[2u * pe + 1u]);
            let cu = clusterPart(pe, loc, h, p, &v, &vs);
            let d = T.dt;
            if (la < K) {
                F[la] += d * cu.i;
                J[la * K + la] += d * cu.ga;
                if (lb < K) { J[la * K + lb] += d * cu.gb; }
                if (lg < K) { J[la * K + lg] += d * cu.gg; }
                if (ld < K) { J[la * K + ld] += d * cu.gd; }
            }
            if (lb < K) {
                F[lb] -= d * cu.i;
                J[lb * K + lb] -= d * cu.gb;
                if (la < K) { J[lb * K + la] -= d * cu.ga; }
                if (lg < K) { J[lb * K + lg] -= d * cu.gg; }
                if (ld < K) { J[lb * K + ld] -= d * cu.gd; }
            }
        }
        // J·x = F をガウスの消去法（部分ピボット選択）で解く
        for (var col = 0u; col < n; col++) {
            var piv = col;
            var best = abs(J[col * K + col]);
            for (var r = col + 1u; r < n; r++) {
                let a = abs(J[r * K + col]);
                if (a > best) { best = a; piv = r; }
            }
            if (piv != col) {
                for (var j = col; j < n; j++) { let t = J[col * K + j]; J[col * K + j] = J[piv * K + j]; J[piv * K + j] = t; }
                let t = F[col]; F[col] = F[piv]; F[piv] = t;
            }
            let dd = J[col * K + col];
            for (var r = col + 1u; r < n; r++) {
                let m = J[r * K + col] / dd;
                if (m != 0.0) {
                    for (var j = col; j < n; j++) { J[r * K + j] -= m * J[col * K + j]; }
                    F[r] -= m * F[col];
                }
            }
        }
        var step = 0.0;
        for (var ii = 0u; ii < n; ii++) {
            let i = n - 1u - ii;
            var s = F[i];
            for (var j = i + 1u; j < n; j++) { s -= J[i * K + j] * F[j]; }
            F[i] = s / J[i * K + i];
        }
        for (var i = 0u; i < n; i++) {
            let x = clamp(F[i], -T.maxStep, T.maxStep);     // 1 回の更新幅を制限する（指数関数の素子で飛びすぎない）
            v[i] -= x;
            step = max(step, abs(x));
        }
        it++;
        if (step < T.stepTol || it >= T.maxIt) { break; }
    }

    // 求めた電圧で部品のパケットを決めて、電荷を確定する
    // アナログの素子（種類 6 以上）のある塊は、求めた電圧そのものを状態にする: 大きなコンデンサや内部抵抗の小さい電圧源は、
    // 1 刻みに接点の浮遊容量（2 pF）の何百万倍もの電荷を出し入れする。それを足し引きした残りで電圧を決めると、単精度の丸めが数 V の誤差になった
    var analog = false;
    for (var k = 0u; k < ne; k++) {
        let pe = cl[es + 2u * k];
        let loc = cl[es + 2u * k + 1u];
        let la = loc & 0xffu;
        let lb = (loc >> 8u) & 0xffu;
        let h = part[2u * pe];
        let p = bitcast<vec4<f32>>(part[2u * pe + 1u]);
        let d = clusterPart(pe, loc, h, p, &v, &vs).i * T.dt;
        if (la < K) { q0[la] -= d; }
        if (lb < K) { q0[lb] += d; }
        acc[pe] += d;
        if (h.x >= 6u) { analog = true; }
    }
    for (var i = 0u; i < n; i++) {
        var qn = q0[i];
        if (analog) { qn = v[i] * cap[i]; }
        q[node[i]] = qn;
        if (slot[i] > 0u) { acc[probeBase + (slot[i] - 1u) * T.batchCap + T.tickInBatch] = qn / cap[i]; }
    }
    acc[T.partCount + c] = max(acc[T.partCount + c], f32(it));
}
`;

    // ---------------------------------------------------------------- まとめ版（create の opt.fused）
    // 小さな回路では、1 刻みの時間の大半が「ディスパッチ 1 回ごとの立ち上げと、メモリを読む待ち」だった
    // （ALU: 空のシェーダーでも 1 回 3 µs、IC 32 個の計算 9 µs、塊 39 個の計算 18 µs）。
    // 配線・IC・塊の 3 つのシェーダーの本体を関数にして 1 つのシェーダーに入れ、ワークグループ 1 個の中で
    // 刻みを回す。段の区切りは storageBarrier()（ワークグループの中のスレッドの待ち合わせ + 書き込みの反映）。
    // 計算の式と順番は 3 つに分けた版と同じなので、結果も同じになる。
    // GPU 全体のうち 1 個の SM しか使わないので、大きな回路では分けた版のほうが速い。
    const stripKernel = (src, WG, name) => src.slice(wgslCommon(WG).length)
        .replace(/^@group\(1\).*$/gm, '')
        .replace(/@compute @workgroup_size\(\d+\)\s*fn main\(@builtin\(global_invocation_id\) gid: vec3<u32>\)/, `fn ${name}(gid: vec3<u32>)`);
    // 協調版の塊（まとめ版の中で、アナログの素子のある回路に使う）: ワークグループの全スレッドで塊を 1 個ずつ解く。
    // オペアンプの帰還では回路のほぼ全体が 1 つの塊になり（接点 17）、1 スレッドが K × K の行列を手元のメモリに持って消去していた。
    // 手元のメモリに入りきらず VRAM の待ちになり、反復 3 回で 1 刻み約 300 µs かかった。
    // 行列はワークグループの共有メモリに置き、部品の電流はスレッド 1 本 = 部品 1 個、行列の組み立ては 1 本 = 行 1 本、
    // 消去は 1 本 = 要素 1 個で分ける。計算の式は 1 スレッドの版と同じ（足す順番だけが違う）。
    // STOP（opt.coopStop、計測用）: 0 = 準備まで、1 = 部品の電流まで、2 = 組み立てまで、3 = 消去まで（どれも反復 1 回で打ち切る）
    const wgslCoop = (WGF, K, PMAX, STOP = 9) => /* wgsl */ `
var<workgroup> cJ: array<f32, ${K * K}>;
var<workgroup> cF: array<f32, ${K}>;
var<workgroup> cV: array<f32, ${K}>;
var<workgroup> cVs: array<f32, ${K}>;
var<workgroup> cV0: array<f32, ${K}>;
var<workgroup> cQ0: array<f32, ${K}>;
var<workgroup> cCap: array<f32, ${K}>;
var<workgroup> cNode: array<u32, ${K}>;
var<workgroup> cSlot: array<u32, ${K}>;
var<workgroup> cCu: array<CurX, ${PMAX}>;
var<workgroup> cU: vec4<u32>;            // (接点の数, 部品の数, 反復を終えるか, アナログか)
fn clusterCoop(c: u32, tid: u32) {
    if (tid == 0u) {
        var an = 0u;
        for (var k = 0u; k < cl[4u * c + 3u]; k++) { if (part[2u * cl[cl[4u * c + 2u] + 2u * k]].x >= 6u) { an = 1u; } }
        cU = vec4<u32>(cl[4u * c + 1u], cl[4u * c + 3u], 0u, an);
    }
    let hd = workgroupUniformLoad(&cU);
    let n = hd.x;
    let ne = hd.y;
    let ns = cl[4u * c];
    let es = cl[4u * c + 2u];
    let probeBase = T.partCount + T.clusterCount;
    for (var i = tid; i < n; i += ${WGF}u) {
        let nd = cl[ns + i];
        let info = nodeInfo[nd];
        var s = 0.0;
        for (var k = u32(lineAdj[nd]); k < u32(lineAdj[nd + 1u]); k++) {
            let a = lineAdj[k];
            let d = lineState[u32(abs(a) - 1)] * T.dt;
            if (a > 0) { s += d; } else { s -= d; }
        }
        cNode[i] = nd; cCap[i] = info.x; cSlot[i] = u32(info.z);
        let qp = q[nd];
        cQ0[i] = qp + s;
        cV0[i] = cQ0[i] / info.x;
        cV[i] = qp / info.x;
        cVs[i] = cV[i];
    }
    workgroupBarrier();
    if (${STOP}u == 0u) { return; }
    if (ne == 0u) {
        if (tid == 0u) {
            q[cNode[0]] = cQ0[0];
            if (cSlot[0] > 0u) { acc[probeBase + (cSlot[0] - 1u) * T.batchCap + T.tickInBatch] = cV0[0]; }
        }
        workgroupBarrier();
        return;
    }
    var pv: array<f32, K>;
    var pvs: array<f32, K>;
    for (var i = 0u; i < n; i++) { pvs[i] = cVs[i]; }
    let d = T.dt;
    var it = 0u;
    loop {
        for (var i = 0u; i < n; i++) { pv[i] = cV[i]; }
        for (var k = tid; k < ne; k += ${WGF}u) {
            let pe = cl[es + 2u * k];
            cCu[k] = clusterPart(pe, cl[es + 2u * k + 1u], part[2u * pe], bitcast<vec4<f32>>(part[2u * pe + 1u]), &pv, &pvs);
        }
        workgroupBarrier();
        if (${STOP}u == 1u) { break; }
        // 行ごとに組み立てる（自分の行に足のある部品だけ足す）
        for (var r = tid; r < n; r += ${WGF}u) {
            var fr = cCap[r] * (cV[r] - cV0[r]);
            for (var j = 0u; j < n; j++) { cJ[r * K + j] = 0.0; }
            cJ[r * K + r] = cCap[r];
            for (var k = 0u; k < ne; k++) {
                let loc = cl[es + 2u * k + 1u];
                let la = loc & 0xffu;
                let lb = (loc >> 8u) & 0xffu;
                let lg = (loc >> 16u) & 0xffu;
                let ld = loc >> 24u;
                if (la != r && lb != r) { continue; }
                let cu = cCu[k];
                var sg = 1.0;
                if (lb == r) { sg = -1.0; }
                fr += sg * d * cu.i;
                if (la < K) { cJ[r * K + la] += sg * d * cu.ga; }
                if (lb < K) { cJ[r * K + lb] += sg * d * cu.gb; }
                if (lg < K) { cJ[r * K + lg] += sg * d * cu.gg; }
                if (ld < K) { cJ[r * K + ld] += sg * d * cu.gd; }
            }
            cF[r] = fr;
        }
        workgroupBarrier();
        if (${STOP}u == 2u) { break; }
        // ガウスの消去法（部分ピボット選択）。対角より下の列は、あとで読まないので書き換えない
        for (var col = 0u; col < n; col++) {
            if (tid == 0u) {
                var piv = col;
                var best = abs(cJ[col * K + col]);
                for (var r = col + 1u; r < n; r++) { let a = abs(cJ[r * K + col]); if (a > best) { best = a; piv = r; } }
                if (piv != col) {
                    for (var j = col; j < n; j++) { let t = cJ[col * K + j]; cJ[col * K + j] = cJ[piv * K + j]; cJ[piv * K + j] = t; }
                    let t = cF[col]; cF[col] = cF[piv]; cF[piv] = t;
                }
            }
            workgroupBarrier();
            let w = n - col;
            let dd = cJ[col * K + col];
            for (var e = tid; e < (w - 1u) * w; e += ${WGF}u) {
                let r = col + 1u + e / w;
                let j = col + e % w;
                let m = cJ[r * K + col] / dd;
                if (j == col) { cF[r] -= m * cF[col]; } else { cJ[r * K + j] -= m * cJ[col * K + j]; }
            }
            workgroupBarrier();
        }
        if (${STOP}u == 3u) { break; }
        if (tid == 0u) {
            var step = 0.0;
            for (var ii = 0u; ii < n; ii++) {
                let i = n - 1u - ii;
                var s = cF[i];
                for (var j = i + 1u; j < n; j++) { s -= cJ[i * K + j] * cF[j]; }
                cF[i] = s / cJ[i * K + i];
            }
            for (var i = 0u; i < n; i++) {
                let x = clamp(cF[i], -T.maxStep, T.maxStep);
                cV[i] -= x;
                step = max(step, abs(x));
            }
            cU.z = select(0u, 1u, step < T.stepTol || it + 1u >= T.maxIt);
        }
        it++;
        if (workgroupUniformLoad(&cU).z != 0u) { break; }
    }
    // 求めた電圧で部品のパケットを決めて、電荷を確定する
    for (var i = 0u; i < n; i++) { pv[i] = cV[i]; }
    for (var k = tid; k < ne; k += ${WGF}u) {
        let pe = cl[es + 2u * k];
        let dq = clusterPart(pe, cl[es + 2u * k + 1u], part[2u * pe], bitcast<vec4<f32>>(part[2u * pe + 1u]), &pv, &pvs).i * d;
        cCu[k].i = dq;
        acc[pe] += dq;
    }
    workgroupBarrier();
    for (var r = tid; r < n; r += ${WGF}u) {
        var qn = cQ0[r];
        for (var k = 0u; k < ne; k++) {
            let loc = cl[es + 2u * k + 1u];
            if ((loc & 0xffu) == r) { qn -= cCu[k].i; }
            if (((loc >> 8u) & 0xffu) == r) { qn += cCu[k].i; }
        }
        if (hd.w != 0u) { qn = cV[r] * cCap[r]; }
        q[cNode[r]] = qn;
        if (cSlot[r] > 0u) { acc[probeBase + (cSlot[r] - 1u) * T.batchCap + T.tickInBatch] = qn / cCap[r]; }
    }
    if (tid == 0u) { acc[T.partCount + c] = max(acc[T.partCount + c], f32(it)); }
    workgroupBarrier();
}
`;
    // sh = 共有メモリに載せる配列の長さ（{ q, nodeInfo, part, cl, icDef, icState, lineAdj }）。null なら全部 VRAM のまま。
    // 載せるときは、バッチの始めに VRAM から写し、刻みは共有メモリの上で回し、終わりに書き換わる配列（q、part、icState）を書き戻す
    const SHARED = [['q', 'f32', 1], ['nodeInfo', 'vec4<f32>', 0], ['part', 'vec4<u32>', 1], ['cl', 'u32', 0], ['icDef', 'u32', 0], ['icState', 'u32', 1], ['lineAdj', 'i32', 0]];
    const wgslFused = ({ WGF, EL, NI, NC, K, icSrc, sh, coop, coopStop = 9 }) => {
        const g = (name) => sh ? 'g_' + name : name;     // VRAM 側の名前
        const copy = (dir) => sh ? SHARED.filter(([, , back]) => dir === 'in' || back).map(([name]) =>
            dir === 'in' ? `for (var i = tid; i < ${sh[name]}u; i += ${WGF}u) { ${name}[i] = g_${name}[i]; }`
                         : `for (var i = tid; i < ${sh[name]}u; i += ${WGF}u) { g_${name}[i] = ${name}[i]; }`).join('\n    ') : '';
        const bar = sh ? (EL ? 'workgroupBarrier(); storageBarrier();' : 'workgroupBarrier();') : 'storageBarrier();';
        return /* wgsl */ `
struct Tick {
    nodeCount: u32, lineCount: u32, clusterCount: u32, partCount: u32,
    tickInBatch: u32, batchCap: u32, maxIt: u32, tick: u32,
    dt: f32, scale: f32, stepTol: f32, maxStep: f32,
}
struct Run { n: u32, a: u32, b: u32, c: u32 }
var<private> T: Tick;
@group(0) @binding(0) var<uniform> RUN: Run;
@group(0) @binding(1) var<storage, read> ticks: array<Tick>;
const ROWW = ${ROW_GROUPS * WGF}u;
@group(1) @binding(0) var<storage, read_write> ${g('q')}: array<f32>;
@group(1) @binding(1) var<storage, read> ${g('nodeInfo')}: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> lineElem: array<vec4<u32>>;
@group(1) @binding(3) var<storage, read_write> lineState: array<f32>;
@group(1) @binding(4) var<storage, read> ${g('lineAdj')}: array<i32>;
@group(1) @binding(5) var<storage, read> ${g('cl')}: array<u32>;
@group(1) @binding(6) var<storage, read_write> ${g('part')}: array<vec4<u32>>;
@group(1) @binding(7) var<storage, read_write> acc: array<f32>;
@group(1) @binding(8) var<storage, read> inputs: array<u32>;
@group(1) @binding(9) var<storage, read> ${g('icDef')}: array<u32>;
@group(1) @binding(10) var<storage, read_write> ${g('icState')}: array<u32>;
${sh ? SHARED.map(([name, type]) => `var<workgroup> ${name}: array<${type}, ${Math.max(1, sh[name])}>;`).join('\n') : ''}
${stripKernel(wgslLines(WGF), WGF, 'lineStep')}
${NI ? stripKernel(icSrc, WGF, 'icStep').replace(/\bvq\[/g, 'q[') : ''}
${stripKernel(wgslClusters(WGF, K), WGF, 'clusterStep')}
${coop ? wgslCoop(WGF, K, coop, coopStop) : ''}
@compute @workgroup_size(${WGF})
fn main(@builtin(local_invocation_index) tid: u32) {
    ${copy('in')}
    ${bar}
    for (var t = 0u; t < RUN.n; t++) {
        T = ticks[t];
        ${EL ? `for (var b = 0u; b < ${EL}u; b += ${WGF}u) { if (b + tid < ${EL}u) { lineStep(vec3<u32>(b + tid, 0u, 0u)); } }
        ${bar}` : ''}
        ${NI ? `for (var b = 0u; b < ${NI}u; b += ${WGF}u) { if (b + tid < ${NI}u) { icStep(vec3<u32>(b + tid, 0u, 0u)); } }
        ${bar}` : ''}
        ${coop ? `for (var c = 0u; c < ${NC}u; c++) { clusterCoop(c, tid); }` : `for (var b = 0u; b < ${NC}u; b += ${WGF}u) { if (b + tid < ${NC}u) { clusterStep(vec3<u32>(b + tid, 0u, 0u)); } }`}
        ${bar}
    }
    ${copy('out')}
}
`;
    };

    // ---------------------------------------------------------------- 配列パイプライン版（create の opt.pipe）
    // 1 回のディスパッチで、1 スレッドが自分の要素の W 刻みぶん（窓）をまとめて進める。配線の電圧も足の強さも、
    // 「要素 × 窓の中の刻み」の配列として VRAM に置く。1 窓 = ディスパッチ 4 回（IC が無ければ 4 だけ）:
    //   1. 入力の足（1 スレッド = 足 1 本）: 前の窓の電圧の配列をしきい値で 0 / 1 にして、IC ごと・刻みごとのビット列に足す
    //   2. IC の中身（1 スレッド = IC 1 個）: 入力のビット列から、出したい出力のビット列を刻みごとに書く。電源の基準電圧と電源端子の定数も書く
    //   3. 足（1 スレッド = 足 1 本）: 出したい出力 → 伝搬遅延 → なまり → 足の強さの配列
    //   4. 塊（1 スレッド = 塊 1 個）: 足の強さの配列を読み、ニュートン法で電圧の配列を書く
    // 毎刻みに VRAM を読み書きするのは配列の要素だけにして、状態と定数は窓の始めに手元の変数へ読み、終わりに書き戻す
    // （1 スレッドの中では、VRAM の読み書き 1 回が約 40 ns かかり、計算より重い）。
    // IC が見る電圧は W − 1 刻みぶん古い。そのぶん、出力を切り替えるまでの待ち（伝搬遅延）を短くして、切り替わる時刻を合わせる。
    // だから W は「いちばん短い伝搬遅延 ÷ 刻み」より短くする（伝搬遅延より短いパルスを通さない性質は、そのぶん弱くなる）。
    // 電源端子の電流（足が押し出した / 引き込んだ電流の合計）は、前の窓の平均を使う（分けた版は 1 刻み前の値）。
    // 使えるのは配線素子のない回路（1 ネット 1 接点）で、電源の立ち上がりを入れない（riseNs = 0）もの。
    const PIPE_ACC = 1e4;       // 電流の合計を整数で足し合わせるときの倍率
    // icState[…] の読み書きを rs(…) / ws(…, …) に書き換える（IC の中身の関数を、手元に写した状態で動かすため）
    function cacheState(src) {
        const conv = (str) => {
            let out = '', i = 0;
            for (;;) {
                const k = str.indexOf('icState[', i);
                if (k < 0) return out + str.slice(i);
                out += str.slice(i, k);
                let d = 1, j = k + 8;
                while (d) { const ch = str[j++]; if (ch === '[') d++; else if (ch === ']') d--; }
                const idx = conv(str.slice(k + 8, j - 1));
                const m = /^\s*=(?!=)/.exec(str.slice(j));
                if (m) { const e = str.indexOf(';', j); out += `ws(${idx}, ${conv(str.slice(j + m[0].length, e)).trim()})`; i = e; }
                else { out += `rs(${idx})`; i = j; }
            }
        };
        return conv(src);
    }
    const wgslPipeHead = (WG, pp) => /* wgsl */ `
struct Run { n: u32, t0: u32, tick: u32, r0: u32 }      // n = この窓の刻み数、t0 = バッチの中の番号
@group(0) @binding(0) var<uniform> RUN: Run;
const ROWW = ${ROW_GROUPS * WG}u;
const PW = ${pp.W}u;
const DT: f32 = ${pp.dt};
const LAG: f32 = ${pp.lag};
const ACC: f32 = ${PIPE_ACC}.0;
const NONE = 0xffffffffu;
`;
    // 1. 入力の足
    const wgslPipeIn = (WG, pp) => wgslPipeHead(WG, pp) + /* wgsl */ `
@group(1) @binding(0) var<storage, read> hist: array<f32>;
@group(1) @binding(1) var<storage, read> refs: array<vec2<f32>>;
@group(1) @binding(2) var<storage, read> pinTab: array<vec4<u32>>;
@group(1) @binding(3) var<storage, read_write> pinBits: array<u32>;
@group(1) @binding(4) var<storage, read_write> inW: array<atomic<u32>>;
@group(1) @binding(5) var<storage, read> icState: array<u32>;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let g = gid.x;
    if (g >= ${pp.NP}u) { return; }
    let a = pinTab[6u * g];
    let ib = (a.z >> 16u) & 0xffu;
    if (ib == 255u) { return; }
    let c = bitcast<vec4<f32>>(pinTab[6u * g + 2u]);
    var bit = pinBits[g];
    let first = icState[pinTab[6u * g + 1u].x] == 0u;
    for (var t = 0u; t < RUN.n; t++) {
        let v = hist[a.x * PW + t] - refs[a.y * PW + t].y;
        if (first && t == 0u) { bit = u32(v > c.z); }
        if (v > c.z + c.w) { bit = 1u; }
        if (v < c.z - c.w) { bit = 0u; }
        if (bit == 1u) { atomicOr(&inW[a.y * PW + t], 1u << ib); }
    }
    pinBits[g] = bit;
}
`;
    // 2. IC の中身
    const wgslPipeLogic = (WG, pp) => {
        const src = wgslIc(64, 1, 'lumped');
        const kinds = cacheState(src.slice(src.indexOf('// ---- 種類ごとの中身'), src.indexOf('@compute')).replace(/T\.dt/g, 'DT'));
        return wgslPipeHead(WG, pp) + /* wgsl */ `
@group(1) @binding(0) var<storage, read> hist: array<f32>;
@group(1) @binding(1) var<storage, read_write> refs: array<vec2<f32>>;
@group(1) @binding(2) var<storage, read_write> inW: array<atomic<u32>>;
@group(1) @binding(3) var<storage, read_write> want: array<vec2<u32>>;
@group(1) @binding(4) var<storage, read_write> drive: array<vec4<f32>>;
@group(1) @binding(5) var<storage, read> icDef: array<u32>;
@group(1) @binding(6) var<storage, read_write> icState: array<u32>;
@group(1) @binding(7) var<storage, read_write> icAcc: array<atomic<i32>>;
@group(1) @binding(8) var<storage, read> icX: array<vec4<u32>>;
// 種類ごとの状態のうち、毎刻み使う先頭の SCN 個を手元に写す（Z80 はレジスタと作業用の 24 個）。
// それ以外（RAM の中身、Z80 の実行の記録）は VRAM を直接読み書きする
var<private> SC: array<u32, 24>;
var<private> SC0: u32;
var<private> SCN: u32;
fn rs(i: u32) -> u32 { let d = i - SC0; if (d < SCN) { return SC[d]; } return icState[i]; }
fn ws(i: u32, v: u32) { let d = i - SC0; if (d < SCN) { SC[d] = v; } else { icState[i] = v; } }
fn P(par: u32, k: u32) -> f32 { return bitcast<f32>(icDef[par + k]); }
${kinds}
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let ic = gid.x;
    if (ic >= ${pp.NI}u) { return; }
    let h = 8u * ic;
    let lutStart = icDef[h + 2u];
    let st = icDef[h + 3u];
    let par = icDef[h + 4u];
    let nv = icDef[h + 5u];
    let ng = icDef[h + 6u];
    let x = icX[ic];                // (電源端子の部品, GND 端子の部品, つながっていない入力のビット, -)
    let kind = icDef[par + 18u];
    let X = icDef[par + 19u];
    let mask = icDef[par + 20u];
    let prm = P(par, 21u);
    let tau = P(par, 14u);
    SC0 = X; SCN = 0u;
    if (kind == 5u) { SCN = 24u; } else if (kind == 1u) { SCN = 1u; } else if (kind == 4u) { SCN = 2u; }
    for (var i = 0u; i < SCN; i++) { SC[i] = icState[X + i]; }
    let count = icState[st];
    var refV = bitcast<f32>(icState[st + 1u]);
    var refG = bitcast<f32>(icState[st + 2u]);
    // 前の窓に、足が押し出した / 引き込んだ電流と、出力の自己消費（どれも刻みごとの合計。平均にして使う）
    let inv = 1.0 / (ACC * f32(PW));
    let iUp = f32(atomicExchange(&icAcc[4u * ic], 0)) * inv;
    let iDn = f32(atomicExchange(&icAcc[4u * ic + 1u], 0)) * inv;
    let gcc = f32(atomicExchange(&icAcc[4u * ic + 2u], 0)) * inv / 5.0;
    for (var t = 0u; t < RUN.n; t++) {
        let first = count == 0u && t == 0u;
        let a = select(min(1.0, DT / tau), 1.0, first);
        var vv = 0.0;
        var vg = 0.0;
        if (nv != NONE) { vv = hist[nv * PW + t]; }
        if (ng != NONE) { vg = hist[ng * PW + t]; }
        refV += a * (vv - refV);
        refG += a * (vg - refG);
        refs[ic * PW + t] = vec2<f32>(refV, refG);
        let inBits = atomicExchange(&inW[ic * PW + t], 0u) | x.z;
        var res = vec2<u32>(0u, 0xffffffffu);
        if (kind == 0u) { res.x = icDef[lutStart + inBits]; }
        else if (kind == 1u) { res = icLatch(X, lutStart, inBits, first); }
        else if (kind == 2u) { res = icRom(lutStart, mask, inBits); }
        else if (kind == 3u) { res = icRam(X, mask, inBits); }
        else if (kind == 4u) { res = icOsc(X, prm, first); }
        else if (kind == 5u) { res = icZ80(X, lutStart, inBits, first); }
        else if (kind == 6u) { res = icFifo(X, inBits, first); }
        else if (kind == 7u) { res = icSd(X, lutStart, inBits); }
        else if (kind == 8u) { res = icXcv(inBits); }
        else if (kind == 9u) { res = icCf(X, lutStart, inBits, first, DT); }
        else if (kind == 10u) { res = icBusm(X, lutStart, inBits, first); }
        else if (kind == 11u) { res = icI88(X, lutStart, inBits, first); }
        else if (kind == 12u) { res = icRamL(X, inBits); }
        else if (kind == 13u) { res = icPor(X, inBits, prm, first, DT, icDef[lutStart]); }
        want[ic * PW + t] = res;
        if (x.x != NONE) { let o = 2u * (x.x * PW + t); drive[o] = vec4<f32>(0.0, 0.0, 0.0, iUp); drive[o + 1u] = vec4<f32>(0.0, 0.0, gcc, refG); }
        if (x.y != NONE) { drive[2u * (x.y * PW + t)] = vec4<f32>(0.0, 0.0, 0.0, -(gcc * max(0.0, refV - refG) + iDn)); }
    }
    for (var i = 0u; i < SCN; i++) { icState[X + i] = SC[i]; }
    icState[st] = max(1u, count + RUN.n);
    icState[st + 1u] = bitcast<u32>(refV);
    icState[st + 2u] = bitcast<u32>(refG);
}
`;
    };
    // 3. 足（入力の足の保護ダイオードや漏れも、ここで強さにする）
    const wgslPipePins = (WG, pp) => wgslPipeHead(WG, pp) + /* wgsl */ `
@group(1) @binding(0) var<storage, read> refs: array<vec2<f32>>;
@group(1) @binding(1) var<storage, read> want: array<vec2<u32>>;
@group(1) @binding(2) var<storage, read> pinTab: array<vec4<u32>>;
@group(1) @binding(3) var<storage, read_write> pinSt: array<vec4<u32>>;
@group(1) @binding(4) var<storage, read_write> drive: array<vec4<f32>>;
@group(1) @binding(5) var<storage, read> icState: array<u32>;
@group(1) @binding(6) var<storage, read_write> icAcc: array<atomic<i32>>;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let g = gid.x;
    if (g >= ${pp.NP}u) { return; }
    let a = pinTab[6u * g];             // (接点, IC, 役割 | 出力のビット << 8 | 入力のビット << 16, 部品)
    let role = a.z & 0xffu;
    let ob = (a.z >> 8u) & 0xffu;
    let ic = a.y;
    let pe = a.w;
    let c2 = bitcast<vec4<f32>>(pinTab[6u * g + 2u]);   // tpd, slew, vth, hyst
    let c3 = bitcast<vec4<f32>>(pinTab[6u * g + 3u]);   // gH, dropH, gL, dropL
    let c4 = bitcast<vec4<f32>>(pinTab[6u * g + 4u]);   // gIn, vInOpen, iccH, iccL
    let c5 = bitcast<vec4<f32>>(pinTab[6u * g + 5u]);   // vMin, vSpan, 両方向か, 保護ダイオード
    let s0 = bitcast<vec4<f32>>(pinSt[2u * g]);
    var cnt = s0.x; var s = s0.y; var jit = s0.z; var since = s0.w;
    let s1 = pinSt[2u * g + 1u];
    var cur = s1.x; var curEn = s1.y;
    let count = icState[pinTab[6u * g + 1u].x] - RUN.n;     // この窓の始めの通し番号（IC の中身の段が、もう窓のぶん進めている）
    let mis = (f32((ic * 5u + ob * 3u) % 7u) - 3.0) * 0.015;
    var iccSum = 0.0;
    for (var t = 0u; t < RUN.n; t++) {
        let first = count == 0u && t == 0u;
        let r = refs[ic * PW + t];
        let k = clamp((r.x - r.y - c5.x) / c5.y, 0.0, 1.0);
        var gUp = 0.0; var vUp = 0.0; var gDn = 0.0; var vDn = 0.0;
        var driving = false;
        if (role != 0u) {
            let w = want[ic * PW + t];
            let wen = (w.y >> ob) & 1u;
            let wnt = select(cur, (w.x >> ob) & 1u, wen == 1u);
            since += DT;
            if (first) { since = 1e6; cur = wnt; curEn = wen; s = f32(cur); cnt = 0.0; }
            if (wnt == cur && wen == curEn) { cnt = 0.0; }
            else {
                if (cnt == 0.0) {
                    let rnd = fract(sin(f32((count + t) % 8192u) * 12.9898 + f32(ic * 17u + ob * 31u)) * 43758.5453);
                    jit = select((rnd - 0.5) * 0.04, rnd, since < 2.5 * c2.x);
                }
                cnt += DT;
                if (cnt >= max(DT, c2.x * (1.0 + mis + jit) - LAG)) { cur = wnt; curEn = wen; cnt = 0.0; since = 0.0; }
            }
            let ds = DT / c2.y;
            s += clamp(f32(cur) - s, -ds, ds);
            since = min(since, 1e6);
            driving = curEn == 1u;
            if (driving) {
                gUp = c3.x * k * s; vUp = r.x - c3.y;
                gDn = c3.z * k * (1.0 - s); vDn = r.y + c3.w;
                if (c5.z > 0.5) { gUp = -gUp; gDn = -gDn; }
                iccSum += mix(c4.w, c4.z, s);
            }
        }
        if (!driving && role != 1u) {
            if (c5.w > 0.0) { gUp = c5.w; vUp = r.y - 0.5; gDn = c5.w; vDn = r.x + 0.5; }
            else { gUp = c4.x * k; vUp = r.y + c4.y; }
        }
        if (pe != NONE) { drive[2u * (pe * PW + t) + 1u] = vec4<f32>(gUp, vUp, gDn, vDn); }
    }
    pinSt[2u * g] = bitcast<vec4<u32>>(vec4<f32>(cnt, s, jit, since));
    pinSt[2u * g + 1u] = vec4<u32>(cur, curEn, 0u, 0u);
    if (iccSum != 0.0) { atomicAdd(&icAcc[4u * ic + 2u], i32(iccSum * ACC)); }
}
`;
    // 4. 塊。式は分けた版（wgslClusters）と同じ。KE = 1 つの塊の部品の数の上限
    const wgslPipeClusters = (WG, K, KE, pp) => wgslPipeHead(WG, pp) + /* wgsl */ `
@group(1) @binding(0) var<storage, read_write> q: array<f32>;
@group(1) @binding(1) var<storage, read> nodeInfo: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> cl: array<u32>;
@group(1) @binding(3) var<storage, read> part: array<vec4<u32>>;        // IC の足の 2 個目は (IC の番号, 1 = 電流を数える | 2 = 電源端子, -, -)
@group(1) @binding(4) var<storage, read_write> acc: array<f32>;
@group(1) @binding(5) var<storage, read> inputs: array<u32>;
@group(1) @binding(6) var<storage, read_write> hist: array<f32>;
@group(1) @binding(7) var<storage, read> drive: array<vec4<f32>>;
@group(1) @binding(8) var<storage, read_write> icAcc: array<atomic<i32>>;
const K = ${K}u;
const KE = ${KE}u;
${wgslPartEval}
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let c = gid.y * ROWW + gid.x;
    if (c >= ${pp.NC}u) { return; }
    let ns = cl[4u * c];
    let n = cl[4u * c + 1u];
    let es = cl[4u * c + 2u];
    let ne = cl[4u * c + 3u];
    let probeBase = ${pp.EP + pp.NC}u;
    var node: array<u32, K>;
    var cap: array<f32, K>;
    var slot: array<u32, K>;
    var qq: array<f32, K>;
    var v0: array<f32, K>;
    var v: array<f32, K>;
    for (var i = 0u; i < n; i++) {
        let nd = cl[ns + i];
        let info = nodeInfo[nd];
        node[i] = nd; cap[i] = info.x; slot[i] = u32(info.z); qq[i] = q[nd];
    }
    if (ne == 0u) {                 // 部品のない接点: 電圧は変わらない（配列は前の値のまま）。プローブだけ書く
        if (slot[0] > 0u) { for (var t = 0u; t < RUN.n; t++) { acc[probeBase + (slot[0] - 1u) * ${pp.batchCap}u + RUN.t0 + t] = qq[0] / cap[0]; } }
        return;
    }
    var pk: array<u32, KE>;         // 種類
    var ploc: array<u32, KE>;       // 塊の中の番号 a | b << 8 | g << 16
    var ppe: array<u32, KE>;        // 部品の番号
    var pfl: array<u32, KE>;        // スイッチ: 押しているか。IC の足: 1 = 電流を数える | 2 = 電源端子
    var pic: array<u32, KE>;        // IC の足: IC の番号
    var pp: array<vec4<f32>, KE>;   // 定数
    var pf: array<vec3<f32>, KE>;   // 電圧固定の端の電圧（a, b, g）
    var pin0: array<f32, KE>;       // IC の足: 一定の電流
    var pacc: array<f32, KE>;
    var pup: array<f32, KE>;
    var pdn: array<f32, KE>;
    for (var k = 0u; k < ne; k++) {
        let pe = cl[es + 2u * k];
        let loc = cl[es + 2u * k + 1u];
        let h = part[2u * pe];
        let p4 = part[2u * pe + 1u];
        pk[k] = h.x; ploc[k] = loc; ppe[k] = pe; pp[k] = bitcast<vec4<f32>>(p4);
        var fx = vec3<f32>(0.0);
        if ((loc & 0xffu) >= K) { fx.x = nodeInfo[h.y].y; }
        if (h.x != 5u && ((loc >> 8u) & 0xffu) >= K) { fx.y = nodeInfo[h.z].y; }
        if (h.x == 1u && ((loc >> 16u) & 0xffu) >= K) { fx.z = nodeInfo[h.w].y; }
        pf[k] = fx;
        pfl[k] = 0u; pic[k] = 0u; pin0[k] = 0.0; pacc[k] = 0.0; pup[k] = 0.0; pdn[k] = 0.0;
        if (h.x == 2u) { pfl[k] = (inputs[h.w >> 5u] >> (h.w & 31u)) & 1u; }
        if (h.x == 5u) { pic[k] = p4.x; pfl[k] = p4.y; }
    }
    var J: array<f32, ${K * K}>;
    var F: array<f32, K>;
    var itMax = 0u;
    for (var t = 0u; t < RUN.n; t++) {
        for (var k = 0u; k < ne; k++) {
            if (pk[k] == 5u) {
                let o = 2u * (ppe[k] * PW + t);
                pp[k] = drive[o + 1u];
                if ((pfl[k] & 2u) != 0u) { pin0[k] = drive[o].w; }
            }
        }
        for (var i = 0u; i < n; i++) { v0[i] = qq[i] / cap[i]; v[i] = v0[i]; }
        // ニュートン法: F_i = C_i·(v_i − v0_i) + dt·Σ 流出電流 = 0
        var it = 0u;
        loop {
            for (var i = 0u; i < n; i++) {
                F[i] = cap[i] * (v[i] - v0[i]);
                for (var j = 0u; j < n; j++) { J[i * K + j] = 0.0; }
                J[i * K + i] = cap[i];
            }
            for (var k = 0u; k < ne; k++) {
                let la = ploc[k] & 0xffu;
                let lb = (ploc[k] >> 8u) & 0xffu;
                let lg = (ploc[k] >> 16u) & 0xffu;
                var va = pf[k].x; var vb = pf[k].y; var vg = pf[k].z;
                if (la < K) { va = v[la]; }
                if (lb < K) { vb = v[lb]; }
                if (lg < K) { vg = v[lg]; }
                if (pk[k] == 5u) { vb = pin0[k]; }
                let cu = partEval(pk[k], pp[k], va, vb, vg, pfl[k] == 1u);
                if (la < K) {
                    F[la] += DT * cu.i;
                    J[la * K + la] += DT * cu.ga;
                    if (lb < K) { J[la * K + lb] += DT * cu.gb; }
                    if (lg < K) { J[la * K + lg] += DT * cu.gg; }
                }
                if (lb < K) {
                    F[lb] -= DT * cu.i;
                    J[lb * K + lb] -= DT * cu.gb;
                    if (la < K) { J[lb * K + la] -= DT * cu.ga; }
                    if (lg < K) { J[lb * K + lg] -= DT * cu.gg; }
                }
            }
            // J·x = F をガウスの消去法（部分ピボット選択）で解く
            for (var col = 0u; col < n; col++) {
                var piv = col;
                var best = abs(J[col * K + col]);
                for (var r = col + 1u; r < n; r++) {
                    let x = abs(J[r * K + col]);
                    if (x > best) { best = x; piv = r; }
                }
                if (piv != col) {
                    for (var j = col; j < n; j++) { let tmp = J[col * K + j]; J[col * K + j] = J[piv * K + j]; J[piv * K + j] = tmp; }
                    let tmp = F[col]; F[col] = F[piv]; F[piv] = tmp;
                }
                let dd = J[col * K + col];
                for (var r = col + 1u; r < n; r++) {
                    let m = J[r * K + col] / dd;
                    if (m != 0.0) {
                        for (var j = col; j < n; j++) { J[r * K + j] -= m * J[col * K + j]; }
                        F[r] -= m * F[col];
                    }
                }
            }
            var step = 0.0;
            for (var ii = 0u; ii < n; ii++) {
                let i = n - 1u - ii;
                var sum = F[i];
                for (var j = i + 1u; j < n; j++) { sum -= J[i * K + j] * F[j]; }
                F[i] = sum / J[i * K + i];
            }
            for (var i = 0u; i < n; i++) {
                let x = clamp(F[i], -(${pp.maxStep}), ${pp.maxStep});     // 1 回の更新幅を制限する（指数関数の素子で飛びすぎない）
                v[i] -= x;
                step = max(step, abs(x));
            }
            it++;
            if (step < ${pp.stepTol} || it >= ${pp.maxIt}u) { break; }
        }
        itMax = max(itMax, it);
        // 求めた電圧で部品のパケットを決めて、電荷を確定する
        for (var k = 0u; k < ne; k++) {
            let la = ploc[k] & 0xffu;
            let lb = (ploc[k] >> 8u) & 0xffu;
            let lg = (ploc[k] >> 16u) & 0xffu;
            var va = pf[k].x; var vb = pf[k].y; var vg = pf[k].z;
            if (la < K) { va = v[la]; }
            if (lb < K) { vb = v[lb]; }
            if (lg < K) { vg = v[lg]; }
            if (pk[k] == 5u) { vb = pin0[k]; }
            let d = partEval(pk[k], pp[k], va, vb, vg, pfl[k] == 1u).i * DT;
            if (la < K) { qq[la] -= d; }
            if (lb < K) { qq[lb] += d; }
            pacc[k] += d;
            if (pk[k] == 5u && (pfl[k] & 1u) != 0u) {
                let p = pp[k];
                if (p.x < 0.0 || va < p.y) { pup[k] += abs(p.x) * (p.y - va); }
                if (p.z < 0.0 || va > p.w) { pdn[k] += abs(p.z) * (va - p.w); }
            }
        }
        for (var i = 0u; i < n; i++) {
            let vn = qq[i] / cap[i];
            hist[node[i] * PW + t] = vn;
            if (slot[i] > 0u) { acc[probeBase + (slot[i] - 1u) * ${pp.batchCap}u + RUN.t0 + t] = vn; }
        }
    }
    for (var i = 0u; i < n; i++) { q[node[i]] = qq[i]; }
    for (var k = 0u; k < ne; k++) {
        acc[ppe[k]] += pacc[k];
        if (pk[k] == 5u && (pfl[k] & 1u) != 0u) {
            if (pup[k] != 0.0) { atomicAdd(&icAcc[4u * pic[k]], i32(pup[k] * ACC)); }
            if (pdn[k] != 0.0) { atomicAdd(&icAcc[4u * pic[k] + 1u], i32(pdn[k] * ACC)); }
        }
    }
    acc[${pp.EP}u + c] = max(acc[${pp.EP}u + c], f32(itMax));
}
`;

    // 配列パイプライン版の準備。create の中から呼ぶ（b = create が持っているバッファーと定数）
    async function createPipe(device, f, opt, b) {
        if (f.ic?.ext?.some(e => e.kind === 14)) throw new Error('create: ATmega328P のある回路は、配列パイプライン版（opt.pipe）では未対応です');
        analogGuard(f, 'createPipe');
        const { N, EP } = f, { dt, WG, KS, NC, cl, batchCap, align } = b;
        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST, C = GPUShaderStage.COMPUTE;
        if (f.EL) throw new Error('opt.pipe は配線素子のない回路（1 ネット 1 接点）だけに使えます');
        if (f.riseNs > 0) throw new Error('opt.pipe は電源の立ち上がり（riseNs）に未対応です');
        const NI = f.ic?.NI ?? 0, def = f.ic?.def, defF = NI ? new Float32Array(def.buffer, def.byteOffset, def.length) : null;
        // 窓の長さ: いちばん短い伝搬遅延の 3/4 まで（発振器は入力を見ないので数えない）。IC が無ければ塊どうしは無関係なので長くてよい
        let minTpd = Infinity;
        for (let i = 0; i < NI; i++) { const par = def[8 * i + 4]; if (def[par + 18] !== 4) minTpd = Math.min(minTpd, defF[par]); }
        const auto = NI ? Math.max(1, Math.min(64, Math.floor(minTpd * 0.75 / dt))) : 64;
        const W = Math.max(1, Math.min(batchCap, opt.pipe === 'auto' || opt.pipe === true ? auto : opt.pipe));
        // 足の表と、部品の表の写し（IC の足の 2 個目を (IC の番号, 印) にする）
        const part2 = b.part.slice(), pins = [], icX = new Uint32Array(Math.max(1, NI) * 4);
        for (let i = 0; i < NI; i++) {
            const h = 8 * i, par = def[h + 4], clampG = defF[par + 17];
            icX[4 * i] = NONE; icX[4 * i + 1] = NONE;
            for (let p = 0; p < def[h + 1]; p++) {
                const o = def[h] + 4 * p, node = def[o], role = def[o + 1], bit = def[o + 2], pe = def[o + 3];
                if (role === 2 || role === 3) { if (pe !== NONE) { icX[4 * i + role - 2] = pe; part2[8 * pe + 4] = i; part2[8 * pe + 5] = 2; } continue; }
                const ob = role === 0 ? 255 : bit & 0xff, ib = role === 0 ? bit : role === 4 ? bit >> 8 : 255;
                if (node === NONE) { if (ib !== 255) icX[4 * i + 2] |= 1 << ib; continue; }      // つながっていない入力は 1
                if (pe !== NONE) { part2[8 * pe + 4] = i; part2[8 * pe + 5] = role === 0 && clampG > 0 ? 0 : 1; }
                pins.push({ node, ic: i, role, ob, ib, pe, st: def[h + 3], par });
            }
        }
        const NP = pins.length;
        const pinTab = new Uint32Array(Math.max(1, NP) * 24), pinTabF = new Float32Array(pinTab.buffer);
        pins.forEach((p, g) => {
            const o = 24 * g;
            pinTab.set([p.node, p.ic, p.role | p.ob << 8 | p.ib << 16, p.pe, p.st], o);
            pinTabF.set([...defF.subarray(p.par, p.par + 14), defF[p.par + 16], defF[p.par + 17]], o + 8);
        });
        // IC の状態は分けた版と同じ並びで持ち、足ごとの分（入力のビット、出力の値と有効、待ち・なまり）だけ別の配列に分ける
        const stateLen = f.ic?.stateLen ?? 0;
        const state0 = new Uint32Array(Math.max(1, stateLen));
        if (opt.initIc && opt.initIc.length === stateLen) state0.set(opt.initIc); else if (stateLen) f.ic.applyInit(state0);
        const pinSt0 = new Uint32Array(Math.max(1, NP) * 8), pinBits0 = new Uint32Array(Math.max(1, NP));
        pins.forEach((p, g) => {
            if (p.ob !== 255) {
                pinSt0.set(state0.subarray(p.st + 6 + 4 * p.ob, p.st + 10 + 4 * p.ob), 8 * g);
                pinSt0[8 * g + 4] = (state0[p.st + 4] >>> p.ob) & 1; pinSt0[8 * g + 5] = (state0[p.st + 5] >>> p.ob) & 1;
            }
            if (p.ib !== 255) pinBits0[g] = (state0[p.st + 3] >>> p.ib) & 1;
        });
        const v0 = (n) => n === NONE ? 0 : f.nodeC[n] > 0 ? (opt.initV?.[n] ?? 0) : f.nodeFixed[n];
        const hist0 = new Float32Array(N * W);
        for (let n = 0; n < N; n++) hist0.fill(v0(n), n * W, (n + 1) * W);
        const refs0 = new Float32Array(Math.max(1, NI) * W * 2);
        for (let i = 0; i < NI; i++) for (let t = 0; t < W; t++) { refs0[2 * (i * W + t)] = v0(def[8 * i + 5]); refs0[2 * (i * W + t) + 1] = v0(def[8 * i + 6]); }
        let KE = 1;
        for (let c = 0; c < NC; c++) KE = Math.max(KE, cl[4 * c + 3]);

        const lit = (x) => Number.isInteger(x) ? x + '.0' : String(x);
        const pp = { W, dt: lit(dt), lag: lit((W - 1) * dt), N, NC, EP, NI, NP, batchCap, maxIt: b.maxIt, stepTol: lit(b.stepTol), maxStep: lit(b.maxStep) };
        const buf = b.buf, u32 = (n) => new Uint32Array(Math.max(4, n));
        const histBuf = buf(hist0, S), refsBuf = buf(refs0, S), inWBuf = buf(u32(NI * W), S), wantBuf = buf(u32(NI * W * 2), S);
        const driveBuf = buf(new Float32Array(Math.max(1, EP) * W * 8), S), pinTabBuf = buf(pinTab, S), pinBitsBuf = buf(pinBits0, S | SRC);
        const pinStBuf = buf(pinSt0, S | SRC), accIcBuf = buf(u32(NI * 4), S), defBuf = buf(NI ? def : u32(4), S), stateBuf = buf(state0, S | SRC);
        const icXBuf = buf(icX, S), partBuf = buf(part2, S);
        const maxWin = Math.floor(batchCap / W);
        const runBuf = device.createBuffer({ size: maxWin * align, usage: GPUBufferUsage.UNIFORM | DST });
        const runData = new ArrayBuffer(maxWin * align), ru = new Uint32Array(runData);
        const runLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 } }] });
        const runGroup = device.createBindGroup({ layout: runLayout, entries: [{ binding: 0, resource: { buffer: runBuf, size: 16 } }] });
        // 段を作る。types: 1 = 書き込みあり
        const stage = async (label, code, bufs, types, count) => {
            const layout = device.createBindGroupLayout({ entries: types.map((t, i) => ({ binding: i, visibility: C, buffer: { type: t ? 'storage' : 'read-only-storage' } })) });
            const group = device.createBindGroup({ layout, entries: bufs.map((x, i) => ({ binding: i, resource: { buffer: x } })) });
            const pipeline = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [runLayout, layout] }),
                compute: { module: await compile(device, code, 'pipe-' + label), entryPoint: 'main' } });
            const g = Math.ceil(count / WG), gx = g <= ROW_GROUPS ? [g, 1] : [ROW_GROUPS, Math.ceil(g / ROW_GROUPS)];
            return { label, run(pass) { pass.setPipeline(pipeline); pass.setBindGroup(1, group); pass.dispatchWorkgroups(gx[0], gx[1]); } };
        };
        const stages = await Promise.all([
            ...(NI ? [
                stage('in', wgslPipeIn(WG, pp), [histBuf, refsBuf, pinTabBuf, pinBitsBuf, inWBuf, stateBuf], [0, 0, 0, 1, 1, 0], NP),
                stage('logic', wgslPipeLogic(WG, pp), [histBuf, refsBuf, inWBuf, wantBuf, driveBuf, defBuf, stateBuf, accIcBuf, icXBuf], [0, 1, 1, 1, 1, 0, 1, 1, 0], NI),
                stage('pins', wgslPipePins(WG, pp), [refsBuf, wantBuf, pinTabBuf, pinStBuf, driveBuf, stateBuf, accIcBuf], [0, 0, 0, 1, 1, 0, 1], NP)] : []),
            stage('clusters', wgslPipeClusters(WG, KS, KE, pp), [b.qBuf, b.nodeBuf, b.clBuf, partBuf, b.accBuf, b.inputBuf, histBuf, driveBuf, accIcBuf], [1, 0, 0, 0, 1, 0, 1, 0, 1], NC)]);
        // n 個の窓を pass に積む（only = 計測用。その段だけを回す）
        function encode(pass, nWin, tick, only) {
            for (let k = 0; k < nWin; k++) { ru[k * align / 4] = W; ru[k * align / 4 + 1] = k * W; ru[k * align / 4 + 2] = tick + k * W; }
            device.queue.writeBuffer(runBuf, 0, runData, 0, nWin * align);
            for (let k = 0; k < nWin; k++) {
                pass.setBindGroup(0, runGroup, [k * align]);
                for (const st of stages) if (!only || only === st.label) st.run(pass);
            }
        }
        // IC の状態を、分けた版と同じ並びにして読む（エンジンを作り直すときの引き継ぎと、画面の表示に使う）
        async function read() {
            if (!NI) return null;
            const sizes = [stateLen * 4, NP * 32, NP * 4], total = sizes.reduce((x, y) => x + y, 0);
            const rb = device.createBuffer({ size: Math.max(16, total), usage: GPUBufferUsage.MAP_READ | DST });
            const enc = device.createCommandEncoder();
            let at = 0;
            [stateBuf, pinStBuf, pinBitsBuf].forEach((x, i) => { if (sizes[i]) enc.copyBufferToBuffer(x, 0, rb, at, sizes[i]); at += sizes[i]; });
            device.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ);
            const all = new Uint32Array(rb.getMappedRange().slice(0));
            rb.unmap(); rb.destroy();
            const out = all.slice(0, stateLen), ps = all.subarray(stateLen, stateLen + NP * 8), pb = all.subarray(stateLen + NP * 8);
            for (let i = 0; i < NI; i++) { const st = def[8 * i + 3]; out[st + 3] = icX[4 * i + 2]; out[st + 4] = 0; out[st + 5] = 0; }
            pins.forEach((p, g) => {
                if (p.ob !== 255) {
                    out.set(ps.subarray(8 * g, 8 * g + 4), p.st + 6 + 4 * p.ob);
                    out[p.st + 4] |= ps[8 * g + 4] << p.ob; out[p.st + 5] |= ps[8 * g + 5] << p.ob;
                }
                if (p.ib !== 255) out[p.st + 3] |= pb[g] << p.ib;
            });
            return out;
        }
        const buffers = [histBuf, refsBuf, inWBuf, wantBuf, driveBuf, pinTabBuf, pinBitsBuf, pinStBuf, accIcBuf, defBuf, stateBuf, icXBuf, partBuf, runBuf];
        return { W, NP, KE, minTpd, maxWin, encode, read, buffers };
    }

    // ---------------------------------------------------------------- 論理だけを出来事で進める版（createLogic）
    // 電圧は解かない。IC の出力を「窓の中の出来事の並び（時刻, 出力のビット, 有効のビット）」として VRAM に置き、
    // 1 回のディスパッチで全 IC（1 スレッド = IC 1 個）が 1 窓ぶん進む。刻みは無く、時刻は 1 / U ns の整数。
    //   読むもの: 入力につながる IC の、前の窓の出来事の並び      書くもの: 自分の、この窓の出来事の並び
    // IC は入力の出来事を時刻の順にたどり、入力のビットが変わった所でだけ中身（表、ラッチ、ROM、RAM、Z80）を動かす。
    // 出したい出力が変わったら「その時刻 + 伝搬遅延」に出力を切り替える予約を自分の待ち行列に入れ、時刻が来た窓で出来事として書く。
    // 窓の長さ W は、入力と出力の相手を持つ IC のいちばん短い伝搬遅延。IC が読むのは前の窓（W だけ古い）の入力だが、
    // 出力はどうせ伝搬遅延だけ遅れて出るので、切り替わる時刻は正確に同じになる（ずれを許しているのではない）。
    // 何も起きない IC は、VRAM を 3 回読むだけで終わる（出力に変化のあった IC が、相手の IC に「見に来い」の印を付ける）。
    // 配線の値の決め方（電圧を解く代わり）: 抵抗でつながった接点をひとまとめの配線とみなし、
    //   押しているスイッチ > 出力を有効にしている IC の足 > プルアップ / プルダウンの抵抗（無ければ 1）の順で決める。
    // 発振器は入力が無いので、自分の窓の出来事をその場で作る。トランジスタ（NMOS）のある回路は未対応。
    const wgslLogic = (o) => {
        const src = wgslIc(64, 1, 'lumped');
        const kinds = cacheState(src.slice(src.indexOf('// ---- 種類ごとの中身'), src.indexOf('@compute')).replace(/T\.dt/g, 'DT'));
        return /* wgsl */ `
// 窓ごとに変わる定数は持たない（窓ごとに束を付け替えると、ディスパッチ 1 回が 2.4 → 3.9 µs に延びる）。
// IC が自分の窓の番号を状態に持ち、窓の始めの時刻と、出来事の並びの表と裏（偶数の窓は表に書いて裏を読む）をそこから決める
@group(0) @binding(0) var<storage, read> lgIc: array<vec4<u32>>;        // IC ごとに 3 個（下の createLogic を参照）
@group(0) @binding(1) var<storage, read> lgTab: array<u32>;             // 入力の元・スイッチ・出力の相手の一覧
// IC ごとに 3 + Q 個: (出力, 有効, 出したい出力, 出したい有効)、(入力, 待ち行列の頭 | 数 << 8 | 印 << 16, 発振器の次の時刻, 窓の番号)、(見たスイッチの版, -, -, -)、待ち行列
@group(0) @binding(2) var<storage, read_write> lgSt: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read> icDef: array<u32>;
@group(0) @binding(4) var<storage, read_write> icState: array<u32>;
@group(0) @binding(5) var<storage, read> inputs: array<u32>;            // スイッチのビット列。最後の 1 個は版（スイッチを変えるたびに増える）
@group(0) @binding(6) var<storage, read_write> status: array<atomic<u32>>;      // [0] 1 = 出来事があふれた、2 = 待ち行列があふれた
@group(0) @binding(7) var<storage, read_write> ev: array<u32>;          // 表と裏。それぞれ IC ごとに EVS 個: 数、(時刻, 出力, 有効) × M。0 個目は窓の始めの値
@group(0) @binding(8) var<storage, read_write> dirty: array<atomic<u32>>;       // 表と裏。「入力に出来事がある」の印（IC ごとに 1 ビット）
const WU = ${o.Wu}u;        // 窓の長さ
const GENW = ${o.genWord}u;
const DW = ${o.DW}u;
const ROWW = ${ROW_GROUPS * o.WG}u;
const NI = ${o.NI}u;
const M = ${o.M}u;
const Q = ${o.Q}u;
const EVS = ${1 + 3 * o.M}u;
const SS = ${3 + o.Q}u;
const INF = 0xffffffffu;
const DT: f32 = 0.0;
var<private> SC: array<u32, 24>;
var<private> SC0: u32;
var<private> SCN: u32;
fn rs(i: u32) -> u32 { let d = i - SC0; if (d < SCN) { return SC[d]; } return icState[i]; }
fn ws(i: u32, v: u32) { let d = i - SC0; if (d < SCN) { SC[d] = v; } else { icState[i] = v; } }
${kinds}
var<private> OB: u32;       // 自分の出来事の並びの位置
var<private> ON: u32;       // 書いた出来事の数（0 個目を除く）
var<private> LB: u32;
var<private> LE: u32;
fn emit(t: u32, bits: u32, en: u32) {
    if (bits == LB && en == LE) { return; }
    LB = bits; LE = en;
    if (ON + 2u > M) {      // あふれた: 最後の出来事を上書きして、窓の終わりの値だけは合わせる
        atomicOr(&status[0], 1u);
        let o = OB + 1u + 3u * ON;
        ev[o + 1u] = bits; ev[o + 2u] = en;
        return;
    }
    ON++;
    let o = OB + 1u + 3u * ON;
    ev[o] = t; ev[o + 1u] = bits; ev[o + 2u] = en;
}
@compute @workgroup_size(${o.WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let ic = gid.y * ROWW + gid.x;
    if (ic >= NI) { return; }
    let a = lgIc[3u * ic];              // (入力の元の一覧の位置, 元の数 | スイッチの数 << 8 | 種類 << 16, 既定の入力, 伝搬遅延)
    let s1 = lgSt[SS * ic + 1u];
    let nSrc = a.y & 0xffu;
    let nSw = (a.y >> 8u) & 0xffu;
    let kind = (a.y >> 16u) & 0xffu;
    var fh = s1.y & 0xffu;
    var fcount = (s1.y >> 8u) & 0xffu;
    var oscNext = s1.z;
    let first = ((s1.y >> 16u) & 1u) == 0u;
    let streak = (s1.y >> 17u) & 3u;    // 出来事の無い窓が続いた数（2 になったら、並びはもう書かなくてよい）
    let wi = s1.w;
    let t0 = wi * WU;                   // 窓の始めの時刻（32 ビットで一周する。差だけを使う）
    let EI = (1u - (wi & 1u)) * (NI * EVS);     // 読む側（前の窓）
    let DI = (1u - (wi & 1u)) * DW;
    let DO = (wi & 1u) * DW;
    let dbit = 1u << (ic & 31u);
    var hit = (atomicLoad(&dirty[DI + (ic >> 5u)]) & dbit) != 0u;
    if (hit) { atomicAnd(&dirty[DI + (ic >> 5u)], ~dbit); }
    var gen = 0u;
    if (nSw > 0u) { gen = inputs[GENW]; if (gen != lgSt[SS * ic + 2u].x) { hit = true; lgSt[SS * ic + 2u].x = gen; } }
    let oscDue = kind == 4u && (first || (oscNext - t0) < WU);
    if (!first && !hit && fcount == 0u && !oscDue && streak >= 2u) { lgSt[SS * ic + 1u].w = wi + 1u; return; }

    let b = lgIc[3u * ic + 1u];         // (スイッチの一覧の位置, 相手の一覧の位置, 発振器の半周期, 相手の数)
    let s0 = lgSt[SS * ic];
    var cur = s0.x; var curEn = s0.y; var want = s0.z; var wantEn = s0.w;
    var inBits = s1.x;
    var changed = first;
    var scUsed = false;
    OB = (wi & 1u) * (NI * EVS) + ic * EVS; ON = 0u;
    if ((hit || first) && kind != 4u) {
        let c = lgIc[3u * ic + 2u];     // (種類ごとの状態の位置, 表の位置, 表の番地のマスク, -)
        var sb: array<u32, ${o.SMAX}>;      // 元ごとの今の出力
        var se: array<u32, ${o.SMAX}>;      // 元ごとの今の有効
        var sp: array<u32, ${o.SMAX}>;      // 次に読む出来事の番号
        var sn: array<u32, ${o.SMAX}>;      // 出来事の数
        var st: array<u32, ${o.SMAX}>;      // 次の出来事の時刻
        var sbase: array<u32, ${o.SMAX}>;
        var rstart: array<u32, ${o.SMAX + 1}>;
        var rr: array<u32, ${o.RMAX}>;      // つなぎ方: 元のビット位置 | 自分のビット位置 << 5 | (本数 − 1) << 10
        var tp = a.x;
        var nr = 0u;
        for (var s = 0u; s < nSrc; s++) {
            let hw = lgTab[tp]; tp++;
            rstart[s] = nr;
            for (var j = 0u; j < (hw >> 24u); j++) { rr[nr] = lgTab[tp]; tp++; nr++; }
            let eb = EI + (hw & 0xffffffu) * EVS;
            let cnt = ev[eb];
            sbase[s] = eb; sn[s] = cnt; sp[s] = 1u;
            sb[s] = ev[eb + 2u]; se[s] = ev[eb + 3u];
            st[s] = INF;
            if (cnt > 1u) { st[s] = ev[eb + 4u]; }
        }
        rstart[nSrc] = nr;
        var swMask = 0u;
        var swVal = 0u;
        for (var j = 0u; j < nSw; j++) {
            let e = lgTab[b.x + j];     // 入力の番号 | 自分のビット位置 << 16 | 押したときの値 << 24
            let idx = e & 0xffffu;
            if (((inputs[idx >> 5u] >> (idx & 31u)) & 1u) == 1u) { swMask |= 1u << ((e >> 16u) & 0xffu); swVal |= ((e >> 24u) & 1u) << ((e >> 16u) & 0xffu); }
        }
        SC0 = c.x; SCN = 0u;
        if (kind == 5u) { SCN = 24u; } else if (kind == 1u) { SCN = 1u; }
        var tcur = 0u;
        var fresh = first;
        loop {
            var inb = a.z;
            for (var s = 0u; s < nSrc; s++) {
                for (var j = rstart[s]; j < rstart[s + 1u]; j++) {
                    let r = rr[j];
                    let len = ((r >> 10u) & 31u) + 1u;
                    let m = select(0xffffffffu, (1u << len) - 1u, len < 32u);
                    let em = ((se[s] >> (r & 31u)) & m) << ((r >> 5u) & 31u);
                    inb = (inb & ~em) | (((sb[s] >> (r & 31u)) << ((r >> 5u) & 31u)) & em);
                }
            }
            inb = (inb & ~swMask) | swVal;
            if (inb != inBits || fresh) {
                if (!scUsed) { scUsed = true; for (var i = 0u; i < SCN; i++) { SC[i] = icState[c.x + i]; } }
                inBits = inb;
                var res = vec2<u32>(0u, 0xffffffffu);
                if (kind == 0u) { res.x = icDef[c.y + inb]; }
                else if (kind == 1u) { res = icLatch(c.x, c.y, inb, fresh); }
                else if (kind == 2u) { res = icRom(c.y, c.z, inb); }
                else if (kind == 3u) { res = icRam(c.x, c.z, inb); }
                else if (kind == 5u) { res = icZ80(c.x, c.y, inb, fresh); }
                else if (kind == 6u) { res = icFifo(c.x, inb, fresh); }
                else if (kind == 7u) { res = icSd(c.x, c.y, inb); }
                else if (kind == 8u) { res = icXcv(inb); }
                else if (kind == 9u) { res = icCf(c.x, c.y, inb, fresh, 0.0); }      // 出来事の版は時間を刻まない: BSY は明けない（CF カードは刻みの版で使う）
                else if (kind == 10u) { res = icBusm(c.x, c.y, inb, fresh); }
                else if (kind == 11u) { res = icI88(c.x, c.y, inb, fresh); }
                else if (kind == 12u) { res = icRamL(c.x, inb); }
                changed = true;
                if (fresh) { cur = res.x; curEn = res.y; want = res.x; wantEn = res.y; fresh = false; }
                else if (res.x != want || res.y != wantEn) {
                    want = res.x; wantEn = res.y;
                    let tAbs = t0 - WU + tcur + a.w;
                    if (fcount >= Q) { atomicOr(&status[0], 2u); fcount = Q - 1u; }
                    lgSt[SS * ic + 3u + ((fh + fcount) % Q)] = vec4<u32>(tAbs, want, wantEn, 0u);
                    fcount++;
                }
            }
            var tmin = INF;
            for (var s = 0u; s < nSrc; s++) { tmin = min(tmin, st[s]); }
            if (tmin == INF) { break; }
            for (var s = 0u; s < nSrc; s++) {
                if (st[s] == tmin) {
                    let o = sbase[s] + 1u + 3u * sp[s];
                    sb[s] = ev[o + 1u]; se[s] = ev[o + 2u];
                    sp[s]++;
                    st[s] = INF;
                    if (sp[s] < sn[s]) { st[s] = ev[o + 3u]; }
                }
            }
            tcur = tmin;
        }
        if (scUsed) { for (var i = 0u; i < SCN; i++) { icState[c.x + i] = SC[i]; } }
    }
    if (kind == 4u && first) { cur = 0u; curEn = 1u; oscNext = t0 + b.z; }
    let cur0 = cur;
    let en0 = curEn;
    LB = cur; LE = curEn;
    if (kind == 4u) {
        loop {
            let d = oscNext - t0;
            if (d >= WU) { break; }
            cur ^= 1u;
            emit(d, cur, curEn);
            oscNext += b.z;
            changed = true;
        }
    }
    loop {
        if (fcount == 0u) { break; }
        let e = lgSt[SS * ic + 3u + fh];
        let d = i32(e.x - t0);
        if (d >= i32(WU)) { break; }
        cur = e.y; curEn = e.z;
        emit(u32(max(d, 0)), cur, curEn);
        fh = (fh + 1u) % Q;
        fcount--;
        changed = true;
    }
    let busy = ON > 0u || first;
    if (busy || streak < 2u) { ev[OB] = ON + 1u; ev[OB + 1u] = 0u; ev[OB + 2u] = cur0; ev[OB + 3u] = en0; }
    let ns = select(min(streak + 1u, 2u), 0u, busy);
    if (ns != streak) { changed = true; }
    if (busy) {
        for (var j = 0u; j < b.w; j++) { let t = lgTab[b.y + j]; atomicOr(&dirty[DO + (t >> 5u)], 1u << (t & 31u)); }
    }
    if (changed) { lgSt[SS * ic] = vec4<u32>(cur, curEn, want, wantEn); }
    lgSt[SS * ic + 1u] = vec4<u32>(inBits, fh | (fcount << 8u) | (1u << 16u) | (ns << 17u), oscNext, wi + 1u);
}
`;
    };

    // 論理だけを出来事で進める版を GPU に載せる。f = flatten の結果（配線素子のない回路）
    // opt: unitsPerNs（時刻の細かさ。既定 16）、maxEvents（1 窓の出来事の上限）、fifo（待ち行列の長さ）、copies（同じ回路を並べる数。規模の計測用）、windowNs（窓の長さの上限）
    async function createLogic(device, f, opt = {}) {
        if (f.ic?.ext?.some(e => e.kind === 14)) throw new Error('createLogic: ATmega328P は未対応です');
        analogGuard(f, 'createLogic');
        const U = opt.unitsPerNs ?? 16, M = opt.maxEvents ?? 8, Q = opt.fifo ?? 8, WG = opt.wg ?? 64, copies = opt.copies ?? 1, batchCap = opt.batchCap ?? 4096;
        const NI0 = f.ic?.NI ?? 0;
        if (!NI0) throw new Error('createLogic: IC のない回路です');
        if (f.EL) throw new Error('createLogic は配線素子のない回路（1 ネット 1 接点）だけに使えます');
        if (f.partType.some(t => t === TYPE.NMOS)) throw new Error('createLogic: トランジスタのある回路は未対応です');
        const def = f.ic.def, defF = new Float32Array(def.buffer, def.byteOffset, def.length), stateLen = f.ic.stateLen;
        const floating = (n) => f.nodeC[n] > 0;
        // 抵抗でつながった接点をひとまとめの配線にする
        const parent = Int32Array.from({ length: f.N }, (_, i) => i);
        const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
        for (let p = 0; p < f.EP; p++) if (f.partType[p] === TYPE.RESISTOR && floating(f.partA[p]) && floating(f.partB[p])) parent[find(f.partA[p])] = find(f.partB[p]);
        const pull = new Map(), sw = new Map(), drivers = new Map(), ignored = [];
        const add = (map, key, x) => { if (!map.has(key)) map.set(key, []); map.get(key).push(x); };
        for (let p = 0; p < f.EP; p++) {
            const t = f.partType[p], A = f.partA[p], B = f.partB[p];
            if (t !== TYPE.RESISTOR && t !== TYPE.SWITCH) continue;
            if (floating(A) === floating(B)) { if (t === TYPE.SWITCH) ignored.push(p); continue; }
            const root = find(floating(A) ? A : B), val = f.nodeFixed[floating(A) ? B : A] > 2.5 ? 1 : 0;
            if (t === TYPE.SWITCH) add(sw, root, { idx: f.partG[p], val });
            else if (!pull.has(root) || f.partP0[p] < pull.get(root).r) pull.set(root, { r: f.partP0[p], val });
        }
        const pinsOf = (i) => Array.from({ length: def[8 * i + 1] }, (_, p) => { const o = def[8 * i] + 4 * p; return { node: def[o], role: def[o + 1], bit: def[o + 2] }; });
        for (let i = 0; i < NI0; i++) for (const p of pinsOf(i)) if ((p.role === 1 || p.role === 4) && p.node !== NONE && floating(p.node)) add(drivers, find(p.node), { ic: i, ob: p.bit & 0xff });
        // IC ごとの入力のつなぎ方
        const ics = [];
        for (let i = 0; i < NI0; i++) {
            const par = def[8 * i + 4], kind = def[par + 18];
            const ic = { kind, defBits: 0, pairs: [], sws: [], fan: new Set(), X: def[par + 19], lut: def[8 * i + 2], mask: def[par + 20] };
            for (const p of pinsOf(i)) {
                if (p.role !== 0 && p.role !== 4) continue;
                const ib = p.role === 0 ? p.bit : p.bit >> 8;
                if (p.node === NONE) { ic.defBits |= 1 << ib; continue; }
                if (!floating(p.node)) { if (f.nodeFixed[p.node] > defF[par + 2]) ic.defBits |= 1 << ib; continue; }
                const root = find(p.node);
                if ((pull.get(root)?.val ?? 1) === 1) ic.defBits |= 1 << ib;
                // 自分の出した値は読まない（同じ足が入力と出力を兼ねるときだけ。同じ IC の別のゲートの出力は読む）
                for (const d of drivers.get(root) ?? []) if (d.ic !== i || p.role !== 4 || d.ob !== (p.bit & 0xff)) ic.pairs.push({ src: d.ic, ob: d.ob, ib });
                for (const s of sw.get(root) ?? []) ic.sws.push(s.idx | ib << 16 | s.val << 24);
            }
            // 伝搬遅延: IC ごとに ±4.5 % ずらす（たすき掛けのラッチが同時に切り替わり続けないように）。出力がしきい値を横切るまでの時間（なまりの半分）を足す
            const mis = ((i * 5) % 7 - 3) * 0.015;
            ic.tpdNs = defF[par] * (1 + mis) + defF[par + 1] * 0.5;
            ic.tpdU = Math.max(1, Math.round(ic.tpdNs * U));
            ic.halfU = Math.max(1, Math.round(defF[par + 21] * U));
            // 元の IC ごとに、ビットが続いている所をまとめる
            ic.pairs.sort((x, y) => x.src - y.src || x.ob - y.ob);
            ic.srcs = [];
            for (const q of ic.pairs) {
                let s = ic.srcs[ic.srcs.length - 1];
                if (!s || s.src !== q.src) ic.srcs.push(s = { src: q.src, runs: [] });
                const r = s.runs[s.runs.length - 1];
                if (r && r.ob + r.len === q.ob && r.ib + r.len === q.ib) r.len++; else s.runs.push({ ob: q.ob, ib: q.ib, len: 1 });
            }
            ics.push(ic);
        }
        ics.forEach((ic, i) => ic.srcs.forEach(s => ics[s.src].fan.add(i)));
        // 窓の長さ: 入力と相手の両方を持つ IC の、いちばん短い伝搬遅延
        let Wu = Infinity;
        for (const ic of ics) if (ic.kind !== 4 && ic.fan.size) Wu = Math.min(Wu, ic.tpdU);
        if (!Number.isFinite(Wu)) Wu = 64 * U;
        if (opt.windowNs) Wu = Math.max(1, Math.min(Wu, Math.round(opt.windowNs * U)));
        const SMAX = Math.max(1, ...ics.map(ic => ic.srcs.length)), RMAX = Math.max(1, ...ics.map(ic => ic.srcs.reduce((n, s) => n + s.runs.length, 0)));
        // 表を作る（copies 個ぶん。IC の番号と状態の位置だけずらす）
        const NI = NI0 * copies, EVS = 1 + 3 * M, SS = 3 + Q;
        const lgIc = new Uint32Array(NI * 12), tab = [];
        for (let m = 0; m < copies; m++) ics.forEach((ic, i) => {
            const o = 12 * (m * NI0 + i), off = m * NI0;
            lgIc[o] = tab.length; lgIc[o + 1] = ic.srcs.length | ic.sws.length << 8 | ic.kind << 16; lgIc[o + 2] = ic.defBits; lgIc[o + 3] = ic.tpdU;
            for (const s of ic.srcs) { tab.push((s.src + off) | s.runs.length << 24); for (const r of s.runs) tab.push(r.ob | r.ib << 5 | (r.len - 1) << 10); }
            lgIc[o + 4] = tab.length; tab.push(...ic.sws);
            lgIc[o + 5] = tab.length; lgIc[o + 6] = ic.halfU; lgIc[o + 7] = ic.fan.size;
            for (const c of ic.fan) tab.push(c + off);
            lgIc[o + 8] = ic.X + m * stateLen; lgIc[o + 9] = ic.lut; lgIc[o + 10] = ic.mask;
        });
        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST, C = GPUShaderStage.COMPUTE;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage, mappedAtCreation: true });
            new data.constructor(b.getMappedRange(0, data.byteLength)).set(data);
            b.unmap();
            return b;
        };
        const ev0 = new Uint32Array(2 * NI * EVS);
        for (let i = 0; i < 2 * NI; i++) ev0[i * EVS] = 1;
        const genWord = Math.max(1, Math.ceil(f.inputs / 32));
        const inputWords = new Uint32Array(genWord + 1);        // 最後の 1 個はスイッチの版
        const DW = Math.ceil(NI / 32) + 1;
        const lgIcBuf = buf(lgIc, S), tabBuf = buf(new Uint32Array(tab.length ? tab : [0]), S), stBuf = buf(new Uint32Array(NI * SS * 4), S | SRC);
        const defBuf = buf(def, S), stateBuf = buf(new Uint32Array(Math.max(1, stateLen * copies)), S | SRC), inputBuf = buf(inputWords, S | DST);
        const statusBuf = buf(new Uint32Array(4), S | SRC | DST);
        const evBuf = buf(ev0, S), dirtyBuf = buf(new Uint32Array(2 * DW), S);
        const l0 = device.createBindGroupLayout({ entries: [0, 0, 1, 0, 1, 0, 1, 1, 1].map((t, i) => ({ binding: i, visibility: C, buffer: { type: t ? 'storage' : 'read-only-storage' } })) });
        const g0 = device.createBindGroup({ layout: l0, entries: [lgIcBuf, tabBuf, stBuf, defBuf, stateBuf, inputBuf, statusBuf, evBuf, dirtyBuf].map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const pipeline = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [l0] }),
            compute: { module: await compile(device, wgslLogic({ WG, NI, M, Q, SMAX, RMAX, Wu, genWord, DW }), 'logic'), entryPoint: 'main' } });
        const g = Math.ceil(NI / WG), gx = g <= ROW_GROUPS ? [g, 1] : [ROW_GROUPS, Math.ceil(g / ROW_GROUPS)];
        let win = 0;

        // n 個の窓を進める（n <= batchCap）。read = true なら、最後に IC の状態と出力を読み戻す
        async function runWindows(n, { read = false } = {}) {
            if (n > batchCap) throw new Error(`n = ${n} が batchCap = ${batchCap} を超えています`);
            const t0 = performance.now();
            const enc = device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, g0);
            for (let k = 0; k < n; k++) pass.dispatchWorkgroups(gx[0], gx[1]);
            pass.end();
            let rb = null;
            const sizes = [16, stateLen * copies * 4, NI * SS * 16];
            if (read) {
                rb = device.createBuffer({ size: sizes[0] + sizes[1] + sizes[2], usage: DST | GPUBufferUsage.MAP_READ });
                enc.copyBufferToBuffer(statusBuf, 0, rb, 0, sizes[0]);
                enc.copyBufferToBuffer(stateBuf, 0, rb, sizes[0], sizes[1]);
                enc.copyBufferToBuffer(stBuf, 0, rb, sizes[0] + sizes[1], sizes[2]);
            }
            device.queue.submit([enc.finish()]);
            win += n;
            const out = { windows: n, ns: n * Wu / U, simNs: win * Wu / U };
            if (!read) { await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - t0; return out; }
            await rb.mapAsync(GPUMapMode.READ);
            const all = new Uint32Array(rb.getMappedRange().slice(0));
            rb.unmap(); rb.destroy();
            out.status = all[0];
            out.icState = all.subarray(4, 4 + stateLen * copies);
            const st = all.subarray(4 + stateLen * copies);
            out.bits = Uint32Array.from({ length: NI }, (_, i) => st[i * SS * 4]);          // IC ごとの出力のビット
            out.enable = Uint32Array.from({ length: NI }, (_, i) => st[i * SS * 4 + 1]);
            out.ms = performance.now() - t0;
            return out;
        }
        function setInput(index, on) {
            if (on) inputWords[index >> 5] |= 1 << (index & 31); else inputWords[index >> 5] &= ~(1 << (index & 31));
            inputWords[genWord]++;       // 版を進める（スイッチを持つ IC が、次の窓で入力を見直す）
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        const buffers = [lgIcBuf, tabBuf, stBuf, defBuf, stateBuf, inputBuf, statusBuf, evBuf, dirtyBuf];
        return { NI, copies, windowNs: Wu / U, unitsPerNs: U, SMAX, RMAX, batchCap, ignoredSwitches: ignored.length,
            tpdNs: ics.map(ic => +ic.tpdNs.toFixed(2)), icExt: f.ic.ext, vramBytes: buffers.reduce((s, b) => s + b.size, 0),
            get simNs() { return win * Wu / U; }, runWindows, setInput, destroy: () => buffers.forEach(b => b.destroy()) };
    }

    async function initDevice() {
        if (!global.navigator?.gpu) throw new Error('このブラウザは WebGPU に対応していません');
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!adapter) throw new Error('WebGPU のアダプターを取得できません');
        // subgroups: DK 法の版（sim/dk.js）がポートの行列の消去に使う（無ければ使わない）
        const device = await adapter.requestDevice({
            requiredFeatures: adapter.features.has('subgroups') ? ['subgroups'] : [],
            requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
                maxBufferSize: adapter.limits.maxBufferSize,
                // まとめ版（opt.fused）は 1 つのシェーダーに 11 本のストレージバッファーと、最大 1024 スレッドのワークグループを使う
                maxStorageBuffersPerShaderStage: adapter.limits.maxStorageBuffersPerShaderStage,
                maxComputeInvocationsPerWorkgroup: adapter.limits.maxComputeInvocationsPerWorkgroup,
                maxComputeWorkgroupSizeX: adapter.limits.maxComputeWorkgroupSizeX,
                maxComputeWorkgroupStorageSize: adapter.limits.maxComputeWorkgroupStorageSize },
        });
        return { device, adapterInfo: adapter.info };
    }

    async function compile(device, code, label) {
        const module = device.createShaderModule({ code, label });
        const info = await module.getCompilationInfo();
        const errs = info.messages.filter(m => m.type === 'error');
        if (errs.length) throw new Error(`WGSL(${label}): ` + errs.map(m => `${m.lineNum}: ${m.message}`).join('\n'));
        return module;
    }

    // 回路（平らな配列）を GPU に載せる。opt: dt, wg, K, batchCap, probes（ノード番号の配列）, maxIt, stepTol, maxStep
    async function create(device, f, opt = {}) {
        const dt = opt.dt, WG = opt.wg ?? 64, K = opt.K ?? 8, batchCap = opt.batchCap ?? 1024;
        const maxIt = opt.maxIt ?? 30, stepTol = opt.stepTol ?? 1e-5, maxStep = opt.maxStep ?? 0.5;
        const probes = opt.probes ?? [];
        if (f.partType.some(t => t === TYPE.CONTACT) || f.xfer?.some(Boolean) || f.ic?.ext?.some(e => e.kind > 15)) throw new Error('この回路は大きすぎるか、計算の版が対応していません（555、コンパレーター、リレー、フォトカプラ、アナログスイッチは、DK 法の版だけが扱います）');
        const only = opt.only;      // 計測用: 'lines' / 'clusters' だけを回す（結果は正しくない）
        const { N, EL, EP } = f;
        const { cl, NC, withParts, maxNodes } = buildClusters(f, K);
        // シェーダーの行列の箱は、実際のいちばん大きなクラスタに合わせる（opt.K は上限。結果は変わらず、箱が小さいほど速い）
        const KS = Math.max(2, maxNodes);
        const adj = buildLineAdj(f);

        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage, mappedAtCreation: true });
            new data.constructor(b.getMappedRange(0, data.byteLength)).set(data);
            b.unmap();
            return b;
        };
        const nodeInfo = new Float32Array(N * 4);
        for (let n = 0; n < N; n++) { nodeInfo[4 * n] = f.nodeC[n]; nodeInfo[4 * n + 1] = f.nodeFixed[n]; }
        probes.forEach((n, i) => { nodeInfo[4 * n + 2] = i + 1; });
        const lineElem = new Uint32Array(Math.max(1, EL) * 4), lineElemF = new Float32Array(lineElem.buffer);
        for (let e = 0; e < EL; e++) { lineElem[4 * e] = f.lineFrom[e]; lineElem[4 * e + 1] = f.lineTo[e]; lineElemF[4 * e + 2] = f.lineL[e]; lineElemF[4 * e + 3] = f.lineR[e]; }
        const part = new Uint32Array(Math.max(1, EP) * 8), partF = new Float32Array(part.buffer);
        // 部品 1 個ぶんの 8 語を詰める（コンデンサは 容量 ÷ 刻み、電圧源は 1 ÷ 内部抵抗 と 1 刻みに進む周期の数、オペアンプは 1 ÷ 抵抗 と 4 本目の端子）
        const packPart = (p) => {
            part[8 * p] = f.partType[p]; part[8 * p + 1] = f.partA[p]; part[8 * p + 2] = f.partB[p]; part[8 * p + 3] = f.partG[p];
            partF[8 * p + 4] = f.partP0[p]; partF[8 * p + 5] = f.partP1[p];
            const t = f.partType[p];
            if (t === TYPE.CAP) partF[8 * p + 4] = f.partP0[p] / dt;
            else if (t === TYPE.VSRC) { partF[8 * p + 4] = 1 / f.partP0[p]; partF[8 * p + 6] = f.partP2[p]; partF[8 * p + 7] = f.partP3[p] * dt * 1e-9; }
            else if (t === TYPE.BJT) partF[8 * p + 6] = f.partP2[p];
            else if (hasD(t)) { partF[8 * p + 4] = 1 / f.partP0[p]; partF[8 * p + 6] = f.partP2[p]; part[8 * p + 7] = f.partD[p]; }
        };
        for (let p = 0; p < EP; p++) packPart(p);
        if (opt.pipe && f.partType.some(t => t >= TYPE.CAP)) throw new Error('create: アナログの素子のある回路は、配列パイプライン版（opt.pipe）では未対応です');
        const accLen = EP + NC + probes.length * batchCap;
        const inputWords = new Uint32Array(Math.max(1, Math.ceil(f.inputs / 32)));

        // opt.initV = 途中の状態から始めるときの接点の電圧（電荷 = 容量 × 電圧 に直して載せる）
        const q0 = new Float32Array(N);
        if (opt.initV) for (let n = 0; n < N; n++) q0[n] = f.nodeC[n] * opt.initV[n];
        const qBuf = buf(q0, S | SRC | DST);
        const nodeBuf = buf(nodeInfo, S);
        const lineElemBuf = buf(lineElem, S);
        const lineStateBuf = buf(new Float32Array(Math.max(1, 2 * EL)), S | SRC | DST);
        const adjBuf = buf(adj, S);
        const clBuf = buf(cl, S);
        const partBuf = buf(part, S | DST);       // DST: setPart で定数を書き換える
        const accBuf = buf(new Float32Array(accLen), S | SRC | DST);
        const inputBuf = buf(inputWords, S | DST);
        const align = device.limits.minUniformBufferOffsetAlignment;
        const TICK_BYTES = 48;
        const tickBuf = device.createBuffer({ size: batchCap * align, usage: GPUBufferUsage.UNIFORM | DST });
        const tickData = new ArrayBuffer(batchCap * align);
        const tu = new Uint32Array(tickData), tf = new Float32Array(tickData);
        for (let k = 0; k < batchCap; k++) {
            const o = k * align / 4;
            tu[o] = N; tu[o + 1] = EL; tu[o + 2] = NC; tu[o + 3] = EP; tu[o + 4] = k; tu[o + 5] = batchCap; tu[o + 6] = maxIt;
            tf[o + 8] = dt; tf[o + 9] = 1; tf[o + 10] = stepTol; tf[o + 11] = maxStep;
        }

        const C = GPUShaderStage.COMPUTE;
        const tickLayout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: TICK_BYTES } }] });
        const layoutOf = (types) => device.createBindGroupLayout({ entries: types.map((t, i) => (
            { binding: i, visibility: C, buffer: { type: t ? 'storage' : 'read-only-storage' } })) });
        const lineLayout = layoutOf([0, 0, 0, 1]);
        const clusterLayout = layoutOf([1, 0, 0, 0, 0, 0, 1, 0]);
        const group = (layout, bufs) => device.createBindGroup({ layout, entries: bufs.map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const tickGroup = device.createBindGroup({ layout: tickLayout, entries: [{ binding: 0, resource: { buffer: tickBuf, size: TICK_BYTES } }] });
        const lineGroup = group(lineLayout, [qBuf, nodeBuf, lineElemBuf, lineStateBuf]);
        const clusterGroup = group(clusterLayout, [qBuf, nodeBuf, lineStateBuf, adjBuf, clBuf, partBuf, accBuf, inputBuf]);
        const pipe = async (code, layout, label) => device.createComputePipelineAsync({
            layout: device.createPipelineLayout({ bindGroupLayouts: [tickLayout, layout] }),
            compute: { module: await compile(device, code, label), entryPoint: 'main' } });
        const [linePipe, clusterPipe] = await Promise.all([
            pipe(wgslLines(WG), lineLayout, 'lines'), pipe(wgslClusters(WG, KS), clusterLayout, 'clusters')]);

        const groups = (count) => { const g = Math.ceil(count / WG); return g <= ROW_GROUPS ? [g, 1] : [ROW_GROUPS, Math.ceil(g / ROW_GROUPS)]; };
        const lineGroups = groups(EL), clusterGroups = groups(NC);
        // 配列パイプライン版（opt.pipe = 窓の刻み数、または 'auto'）
        const pl = opt.pipe ? await createPipe(device, f, opt, { dt, WG, KS, NC, cl, batchCap, align, maxIt, stepTol, maxStep, part, buf, qBuf, nodeBuf, clBuf, accBuf, inputBuf }) : null;
        const icPass = pl ? { buffers: pl.buffers, read: pl.read }
            : f.ic?.NI ? await createIcPass(device, f, 'lumped', WG, tickLayout, qBuf, nodeBuf, partBuf, '', opt.initIc) : null;

        // まとめ版（opt.fused）: 1 バッチ = ワークグループ 1 個のディスパッチ 1 回
        // opt.fused = true で常に、'auto' なら配線・IC・塊のどれも 1024 個以下のときだけ使う
        // （1 スレッド = 1 個で足りる規模。それより大きい回路は GPU 全体を使える分けた版のほうが速いと見ている。未計測）
        let fused = null;
        if (!pl && (opt.fused === true || (opt.fused === 'auto' && Math.max(EL, f.ic?.NI ?? 0, NC) <= 1024))) {
            const NI = f.ic?.NI ?? 0;
            const WGF = Math.min(device.limits.maxComputeInvocationsPerWorkgroup, Math.max(32, 2 ** Math.ceil(Math.log2(Math.max(1, EL, NI, NC)))));
            const sh = { q: N, nodeInfo: N, part: 2 * Math.max(1, EP), cl: cl.length, icDef: NI ? f.ic.def.length : 1, icState: NI ? f.ic.stateLen : 1, lineAdj: adj.length };
            // 協調版の塊: アナログの素子があり、塊が少ないとき（opt.coop = false で切る）。PMAX = 1 つの塊の部品の数の最大
            let PMAX = 0;
            for (let c = 0; c < NC; c++) PMAX = Math.max(PMAX, cl[4 * c + 3]);
            const coop = opt.coop !== false && f.partType.some(t => t >= TYPE.CAP) && NC <= 64 ? Math.max(1, PMAX) : 0;
            const coopBytes = coop ? 4 * (KS * KS + 9 * KS + 5 * coop + 4) : 0;
            const shBytes = 4 * (sh.q + 4 * sh.nodeInfo + 4 * sh.part + sh.cl + sh.icDef + sh.icState + sh.lineAdj);
            const useShared = opt.fusedShared !== false && shBytes + coopBytes <= device.limits.maxComputeWorkgroupStorageSize;
            const code = wgslFused({ WGF, EL, NI, NC, K: KS, icSrc: NI ? onlyKinds(wgslIc(WGF, NI, 'lumped'), f.ic.ext) : '', sh: useShared ? sh : null, coop, coopStop: opt.coopStop });
            const ro = 'read-only-storage', rw = 'storage';
            const l0 = device.createBindGroupLayout({ entries: [
                { binding: 0, visibility: C, buffer: { type: 'uniform' } }, { binding: 1, visibility: C, buffer: { type: ro } }] });
            const l1 = device.createBindGroupLayout({ entries: [rw, ro, ro, rw, ro, ro, rw, rw, ro, ro, rw].map((type, i) => ({ binding: i, visibility: C, buffer: { type } })) });
            const pipeline = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [l0, l1] }),
                compute: { module: await compile(device, code, 'fused'), entryPoint: 'main' } });
            const runBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | DST });
            const ticksBuf = device.createBuffer({ size: batchCap * TICK_BYTES, usage: S | DST });
            const dummy = () => device.createBuffer({ size: 16, usage: S });
            const [defBuf, stateBuf] = icPass ? icPass.buffers : [dummy(), dummy()];
            const g0 = device.createBindGroup({ layout: l0, entries: [{ binding: 0, resource: { buffer: runBuf } }, { binding: 1, resource: { buffer: ticksBuf } }] });
            const g1 = group(l1, [qBuf, nodeBuf, lineElemBuf, lineStateBuf, adjBuf, clBuf, partBuf, accBuf, inputBuf, defBuf, stateBuf]);
            fused = { WGF, coop, shared: useShared ? shBytes : 0, pipeline, runBuf, ticksBuf, g0, g1, packed: new Uint32Array(batchCap * TICK_BYTES / 4), buffers: [runBuf, ticksBuf] };
        }

        const rbBytes = (N + EL + accLen) * 4;
        const freeReadbacks = [];
        let tick = 0, lastScale = 1;
        const scaleAt = (t) => f.riseNs > 0 ? Math.min(1, (t + 1) * dt / f.riseNs) : 1;

        // n 刻み進める（n <= batchCap）。read = false なら読み戻さず、GPU の処理が終わるのを待つだけ
        async function runBatch(n, { read = true } = {}) {
            if (n > batchCap) throw new Error(`n = ${n} が batchCap = ${batchCap} を超えています`);
            const t0 = performance.now();
            const nWin = pl ? Math.max(1, Math.min(pl.maxWin, Math.ceil(n / pl.W))) : 0;
            if (pl) n = nWin * pl.W;        // 窓の単位に切り上げる（進めた刻み数は結果の ticks に入る）
            for (let k = 0; k < n; k++) { tf[k * align / 4 + 9] = scaleAt(tick + k); tu[k * align / 4 + 7] = (tick + k) >>> 0; }
            lastScale = scaleAt(tick + n - 1);
            const enc = device.createCommandEncoder();
            if (EL) enc.clearBuffer(lineStateBuf, EL * 4, EL * 4);
            enc.clearBuffer(accBuf, 0, (EP + NC) * 4);
            const pass = enc.beginComputePass();
            if (pl) pl.encode(pass, nWin, tick, only);
            else if (fused) {
                const W = TICK_BYTES / 4;
                for (let k = 0; k < n; k++) fused.packed.set(tu.subarray(k * align / 4, k * align / 4 + W), k * W);
                device.queue.writeBuffer(fused.ticksBuf, 0, fused.packed, 0, n * W);
                device.queue.writeBuffer(fused.runBuf, 0, new Uint32Array([n, 0, 0, 0]));
                pass.setPipeline(fused.pipeline);
                pass.setBindGroup(0, fused.g0);
                pass.setBindGroup(1, fused.g1);
                pass.dispatchWorkgroups(1);
            } else device.queue.writeBuffer(tickBuf, 0, tickData, 0, n * align);
            for (let k = 0; k < (fused || pl ? 0 : n); k++) {
                pass.setBindGroup(0, tickGroup, [k * align]);
                if (EL && only !== 'clusters') {
                    pass.setPipeline(linePipe);
                    pass.setBindGroup(1, lineGroup);
                    pass.dispatchWorkgroups(lineGroups[0], lineGroups[1]);
                }
                if (icPass) icPass.run(pass);
                if (only !== 'lines') {
                    pass.setPipeline(clusterPipe);
                    pass.setBindGroup(1, clusterGroup);
                    pass.dispatchWorkgroups(clusterGroups[0], clusterGroups[1]);
                }
            }
            pass.end();
            let rb = null;
            if (read) {
                rb = freeReadbacks.pop() ?? device.createBuffer({ size: rbBytes, usage: DST | GPUBufferUsage.MAP_READ });
                enc.copyBufferToBuffer(qBuf, 0, rb, 0, N * 4);
                if (EL) enc.copyBufferToBuffer(lineStateBuf, EL * 4, rb, N * 4, EL * 4);
                enc.copyBufferToBuffer(accBuf, 0, rb, (N + EL) * 4, accLen * 4);
            }
            device.queue.submit([enc.finish()]);
            const t1 = performance.now();
            tick += n;
            const out = { ticks: n, tick, scale: lastScale, encodeMs: t1 - t0 };
            if (!read) { await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - t0; return out; }
            await rb.mapAsync(GPUMapMode.READ);
            const all = new Float32Array(rb.getMappedRange().slice(0));
            rb.unmap();
            freeReadbacks.push(rb);
            out.q = all.subarray(0, N);
            out.lineAcc = all.subarray(N, N + EL);
            out.partAcc = all.subarray(N + EL, N + EL + EP);
            out.iters = all.subarray(N + EL + EP, N + EL + EP + NC);
            out.probe = probes.map((_, i) => all.subarray(N + EL + EP + NC + i * batchCap, N + EL + EP + NC + i * batchCap + n));
            out.ms = performance.now() - t0;
            return out;
        }

        // 入力（スイッチ）を設定する。次の runBatch から効く
        function setInput(index, on) {
            if (on) inputWords[index >> 5] |= 1 << (index & 31); else inputWords[index >> 5] &= ~(1 << (index & 31));
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        // 部品の定数を、走らせたまま変える（可変抵抗のつまみ、発生器の周波数や振幅）。k = 回路の素子の番号、vals = [p0, p1, p2, p3]（flatten と同じ意味。抵抗は [抵抗 kΩ]）
        function setPart(k, vals) {
            const p = f.partIndex.indexOf(k);
            if (p < 0) return false;
            [f.partP0[p], f.partP1[p], f.partP2[p], f.partP3[p]] = [vals[0] ?? f.partP0[p], vals[1] ?? f.partP1[p], vals[2] ?? f.partP2[p], vals[3] ?? f.partP3[p]];
            packPart(p);
            device.queue.writeBuffer(partBuf, p * 32, part, p * 8, 8);
            return true;
        }
        // 直流の動作点から始める（アナログの基板）。コンデンサだけ刻みを k 倍に見せ（容量 ÷ (k × 刻み)）、発生器の交流を止めて ticks 刻み回す。
        // 結合や電源のコンデンサ（時定数 100 ms 級）が、画面の 1 秒に回路の 10 ms では 1 分近く充電され続け、波形が上下に流れたため。
        // 終わったら定数を元に戻す。刻みの通し番号は進む（発生器の位相が変わるだけ）
        // k の既定 = コンデンサの見かけの刻みが 1 ms になる倍率（48 kHz の刻みで 500 倍 = 10 ms にすると、ニュートン法が壊れた）
        async function settle(ticks = 1000, k = Math.max(1, 1e6 / dt)) {
            if (!f.partType.some(t => t === TYPE.CAP)) return 0;
            for (let p = 0; p < EP; p++) {
                if (f.partType[p] === TYPE.CAP) partF[8 * p + 4] = f.partP0[p] / (dt * k);
                else if (f.partType[p] === TYPE.VSRC) partF[8 * p + 6] = 0;
            }
            device.queue.writeBuffer(partBuf, 0, part);
            for (let done = 0; done < ticks; done += 1024) await runBatch(Math.min(1024, ticks - done), { read: false });
            for (let p = 0; p < EP; p++) packPart(p);
            device.queue.writeBuffer(partBuf, 0, part);
            return ticks;
        }
        function setAllInputs(fn) {     // fn(index) → 押しているか
            inputWords.fill(0);
            for (let i = 0; i < f.inputs; i++) if (fn(i)) inputWords[i >> 5] |= 1 << (i & 31);
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        // 読み戻した電荷からノード n の電圧を求める
        const voltage = (out, n) => f.nodeC[n] > 0 ? out.q[n] / f.nodeC[n] : f.nodeFixed[n] * out.scale;

        const buffers = [qBuf, nodeBuf, lineElemBuf, lineStateBuf, adjBuf, clBuf, partBuf, accBuf, inputBuf, tickBuf, ...(icPass?.buffers ?? []), ...(fused?.buffers ?? [])];
        const destroy = () => { buffers.forEach(b => b.destroy()); freeReadbacks.forEach(b => b.destroy()); };
        const vramBytes = buffers.reduce((s, b) => s + b.size, 0);
        return { N, EL, EP, NC, withParts, maxNodes, WG, K: KS, batchCap, dt, vramBytes, fused: fused ? fused.WGF : 0, coop: fused?.coop ?? 0, fusedShared: fused?.shared ?? 0, pipe: pl ? pl.W : 0,
            readIcState: async (full = false) => icPass ? icPass.read(full) : null, icExt: f.ic?.ext ?? [],
            writeIcState: (off, data) => { if (icPass) icPass.write(off, data); },
            get tick() { return tick; }, runBatch, setInput, setAllInputs, setPart, settle, voltage, destroy };
    }


    // ---------------------------------------------------------------- 素子ごとに解く版（1 スレッド = 1 素子）
    // クラスタも行列も使わない。1 刻み = ディスパッチ 2 回。
    //   E. 素子（配線も部品も）: 刻みの始めの電圧から、その素子が運ぶパケットを 1 つ決める
    //   N. ノード: つながる素子のパケットを足す
    // 部品は、自分の両端だけの小さな問題を解く（後退オイラー）。ノードの容量は、つながる部品の数で等分して使う。
    //   x = dt · I(Va − x / Ca', Vb + x / Cb')    （x = パケット、Ca' = ノードの容量 ÷ 部品数）
    // 強い素子（1 Ω のスイッチ）でも、運べる電荷は「割り当てられた容量の電圧差をなくす分」までなので発散しない。
    // そのかわり、強い素子どうしの釣り合いは 1 刻みでは決まらず、数刻みかけて落ち着く。ゲート電圧は刻みの始めの値。
    const wgslElements = (WG) => wgslCommon(WG) + /* wgsl */ `
@group(1) @binding(0) var<storage, read> q: array<f32>;
@group(1) @binding(1) var<storage, read> nodeInfo: array<vec4<f32>>;    // (容量, 固定電圧, プローブ番号 + 1, 部品 1 個に割り当てる容量)
@group(1) @binding(2) var<storage, read> elem: array<vec4<u32>>;        // 2 個で 1 素子: (種類, a, b, g)、(p0, p1, -, -)。配線が先
// [0, E): この刻みのパケット、[E, 2E): バッチの間のパケットの合計、[2E, 2E + EL): 配線の電流
@group(1) @binding(3) var<storage, read_write> st: array<f32>;
@group(1) @binding(4) var<storage, read> inputs: array<u32>;
${wgslPartEval}
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let e = gid.y * ROWW + gid.x;
    let E = T.lineCount + T.partCount;
    if (e >= E) { return; }
    let h = elem[2u * e];
    let p = bitcast<vec4<f32>>(elem[2u * e + 1u]);
    let ia = nodeInfo[h.y];
    let ib = nodeInfo[h.z];
    var va = ia.y * T.scale;
    var vb = ib.y * T.scale;
    if (ia.x > 0.0) { va = q[h.y] / ia.x; }
    if (ib.x > 0.0) { vb = q[h.z] / ib.x; }
    var d = 0.0;
    if (h.x == 3u) {                                        // 配線（陽的）
        let i0 = st[2u * E + e];
        let i = i0 + T.dt / p.x * (va - vb - p.y * i0);
        st[2u * E + e] = i;
        d = i * T.dt;
    } else {
        var ka = 0.0;                                       // 1 / 割り当てられた容量（固定ノードは 0）
        var kb = 0.0;
        if (ia.x > 0.0) { ka = 1.0 / ia.w; }
        if (ib.x > 0.0) { kb = 1.0 / ib.w; }
        let ks = ka + kb;
        if (h.x == 0u || h.x == 2u) {                       // 抵抗、スイッチ: 式で解ける
            var g = 1.0 / p.x;
            if (h.x == 2u && ((inputs[h.w >> 5u] >> (h.w & 31u)) & 1u) == 0u) { g = 0.0; }
            d = T.dt * g * (va - vb) / (1.0 + T.dt * g * ks);
        } else {                                            // LED、NMOS
            var vg = 0.0;
            if (h.x == 1u) {
                let ig = nodeInfo[h.w];
                vg = ig.y * T.scale;
                if (ig.x > 0.0) { vg = q[h.w] / ig.x; }
            }
            let s = select(-1.0, 1.0, va >= vb);            // x = 電圧の高い側から低い側へ動く電荷（0 以上）
            let c0 = partEval(h.x, p, va, vb, vg, false);
            let x0 = max(0.0, T.dt * s * c0.i);
            var x = x0;
            if (ks > 0.0 && x0 > 0.0) {
                var lo = 0.0;
                var hi = min(x0, abs(va - vb) / ks);        // 解は x0 以下、かつ電圧差をなくす電荷以下
                for (var it = 0u; it < 5u; it++) {          // 二分法で囲んでから
                    let mid = 0.5 * (lo + hi);
                    let c = partEval(h.x, p, va - s * mid * ka, vb + s * mid * kb, vg, false);
                    if (mid - T.dt * s * c.i > 0.0) { hi = mid; } else { lo = mid; }
                }
                x = 0.5 * (lo + hi);
                for (var it = 0u; it < 2u; it++) {          // ニュートン法で仕上げる
                    let c = partEval(h.x, p, va - s * x * ka, vb + s * x * kb, vg, false);
                    let f = x - T.dt * s * c.i;
                    let df = 1.0 + T.dt * (c.ga * ka - c.gb * kb);
                    x = clamp(x - f / df, lo, hi);
                }
            }
            d = s * x;
        }
    }
    st[e] = d;
    st[E + e] += d;
}
`;

    const wgslNodes = (WG) => wgslCommon(WG) + /* wgsl */ `
@group(1) @binding(0) var<storage, read_write> q: array<f32>;
@group(1) @binding(1) var<storage, read> nodeInfo: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read> st: array<f32>;
@group(1) @binding(3) var<storage, read> adj: array<i32>;               // [0..N] = 開始位置、以降 ±(素子番号 + 1)（+ は流入）
@group(1) @binding(4) var<storage, read_write> probe: array<f32>;       // プローブ番号 × batchCap + 刻み

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let n = gid.y * ROWW + gid.x;
    if (n >= T.nodeCount) { return; }
    let info = nodeInfo[n];
    if (info.x <= 0.0) { return; }
    var s = 0.0;
    for (var k = u32(adj[n]); k < u32(adj[n + 1u]); k++) {
        let a = adj[k];
        if (a > 0) { s += st[u32(a - 1)]; } else { s -= st[u32(-a - 1)]; }
    }
    let qn = q[n] + s;
    q[n] = qn;
    let slot = u32(info.z);
    if (slot > 0u) { probe[(slot - 1u) * T.batchCap + T.tickInBatch] = qn / info.x; }
}
`;

    // 素子ごとに解く版を GPU に載せる。使い方は create と同じ
    async function createLocal(device, f, opt = {}) {
        analogGuard(f, 'createLocal');
        const dt = opt.dt, WG = opt.wg ?? 64, batchCap = opt.batchCap ?? 1024;
        const probes = opt.probes ?? [];
        const { N, EL, EP } = f, E = EL + EP;
        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage, mappedAtCreation: true });
            new data.constructor(b.getMappedRange(0, data.byteLength)).set(data);
            b.unmap();
            return b;
        };
        // 素子の表（配線が先）と、ノードごとの素子の一覧
        const elem = new Uint32Array(Math.max(1, E) * 8), elemF = new Float32Array(elem.buffer);
        const deg = new Uint32Array(N), partDeg = new Uint32Array(N);
        for (let e = 0; e < EL; e++) {
            elem[8 * e] = TYPE.LINE; elem[8 * e + 1] = f.lineFrom[e]; elem[8 * e + 2] = f.lineTo[e];
            elemF[8 * e + 4] = f.lineL[e]; elemF[8 * e + 5] = f.lineR[e];
            deg[f.lineFrom[e]]++; deg[f.lineTo[e]]++;
        }
        for (let p = 0; p < EP; p++) {
            const e = EL + p;
            elem[8 * e] = f.partType[p]; elem[8 * e + 1] = f.partA[p]; elem[8 * e + 2] = f.partB[p]; elem[8 * e + 3] = f.partG[p];
            elemF[8 * e + 4] = f.partP0[p]; elemF[8 * e + 5] = f.partP1[p];
            deg[f.partA[p]]++; deg[f.partB[p]]++; partDeg[f.partA[p]]++; partDeg[f.partB[p]]++;
        }
        const adj = new Int32Array(N + 1 + 2 * E);
        let pos = N + 1;
        for (let n = 0; n < N; n++) { adj[n] = pos; pos += deg[n]; }
        adj[N] = pos;
        deg.fill(0);
        for (let e = 0; e < E; e++) {
            const a = elem[8 * e + 1], b = elem[8 * e + 2];
            adj[adj[a] + deg[a]++] = -(e + 1);
            adj[adj[b] + deg[b]++] = e + 1;
        }
        const nodeInfo = new Float32Array(N * 4);
        for (let n = 0; n < N; n++) {
            nodeInfo[4 * n] = f.nodeC[n]; nodeInfo[4 * n + 1] = f.nodeFixed[n];
            nodeInfo[4 * n + 3] = f.nodeC[n] / Math.max(1, partDeg[n]);
        }
        probes.forEach((n, i) => { nodeInfo[4 * n + 2] = i + 1; });
        const inputWords = new Uint32Array(Math.max(1, Math.ceil(f.inputs / 32)));

        const qBuf = buf(new Float32Array(N), S | SRC | DST);
        const nodeBuf = buf(nodeInfo, S);
        const elemBuf = buf(elem, S);
        const stBuf = buf(new Float32Array(2 * E + Math.max(1, EL)), S | SRC | DST);
        const adjBuf = buf(adj, S);
        const probeBuf = buf(new Float32Array(Math.max(1, probes.length * batchCap)), S | SRC);
        const inputBuf = buf(inputWords, S | DST);
        const align = device.limits.minUniformBufferOffsetAlignment;
        const TICK_BYTES = 48;
        const tickBuf = device.createBuffer({ size: batchCap * align, usage: GPUBufferUsage.UNIFORM | DST });
        const tickData = new ArrayBuffer(batchCap * align);
        const tu = new Uint32Array(tickData), tf = new Float32Array(tickData);
        for (let k = 0; k < batchCap; k++) {
            const o = k * align / 4;
            tu[o] = N; tu[o + 1] = EL; tu[o + 2] = 0; tu[o + 3] = EP; tu[o + 4] = k; tu[o + 5] = batchCap;
            tf[o + 8] = dt; tf[o + 9] = 1;
        }
        const C = GPUShaderStage.COMPUTE;
        const tickLayout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: TICK_BYTES } }] });
        const layoutOf = (types) => device.createBindGroupLayout({ entries: types.map((t, i) => (
            { binding: i, visibility: C, buffer: { type: t ? 'storage' : 'read-only-storage' } })) });
        const elemLayout = layoutOf([0, 0, 0, 1, 0]), nodeLayout = layoutOf([1, 0, 0, 0, 1]);
        const group = (layout, bufs) => device.createBindGroup({ layout, entries: bufs.map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const tickGroup = device.createBindGroup({ layout: tickLayout, entries: [{ binding: 0, resource: { buffer: tickBuf, size: TICK_BYTES } }] });
        const elemGroup = group(elemLayout, [qBuf, nodeBuf, elemBuf, stBuf, inputBuf]);
        const nodeGroup = group(nodeLayout, [qBuf, nodeBuf, stBuf, adjBuf, probeBuf]);
        const pipe = async (code, layout, label) => device.createComputePipelineAsync({
            layout: device.createPipelineLayout({ bindGroupLayouts: [tickLayout, layout] }),
            compute: { module: await compile(device, code, label), entryPoint: 'main' } });
        const [elemPipe, nodePipe] = await Promise.all([
            pipe(wgslElements(WG), elemLayout, 'elements'), pipe(wgslNodes(WG), nodeLayout, 'nodes')]);
        const groups = (count) => { const g = Math.ceil(count / WG); return g <= ROW_GROUPS ? [g, 1] : [ROW_GROUPS, Math.ceil(g / ROW_GROUPS)]; };
        const elemGroups = groups(E), nodeGroups = groups(N);

        const P = probes.length * batchCap;
        const rbBytes = Math.max(16, (N + E + P) * 4);
        const freeReadbacks = [];
        let tick = 0, lastScale = 1;
        const scaleAt = (t) => f.riseNs > 0 ? Math.min(1, (t + 1) * dt / f.riseNs) : 1;

        async function runBatch(n, { read = true } = {}) {
            if (n > batchCap) throw new Error(`n = ${n} が batchCap = ${batchCap} を超えています`);
            const t0 = performance.now();
            for (let k = 0; k < n; k++) tf[k * align / 4 + 9] = scaleAt(tick + k);
            lastScale = scaleAt(tick + n - 1);
            device.queue.writeBuffer(tickBuf, 0, tickData, 0, n * align);
            const enc = device.createCommandEncoder();
            enc.clearBuffer(stBuf, E * 4, E * 4);
            const pass = enc.beginComputePass();
            for (let k = 0; k < n; k++) {
                pass.setBindGroup(0, tickGroup, [k * align]);
                pass.setPipeline(elemPipe);
                pass.setBindGroup(1, elemGroup);
                pass.dispatchWorkgroups(elemGroups[0], elemGroups[1]);
                pass.setPipeline(nodePipe);
                pass.setBindGroup(1, nodeGroup);
                pass.dispatchWorkgroups(nodeGroups[0], nodeGroups[1]);
            }
            pass.end();
            let rb = null;
            if (read) {
                rb = freeReadbacks.pop() ?? device.createBuffer({ size: rbBytes, usage: DST | GPUBufferUsage.MAP_READ });
                enc.copyBufferToBuffer(qBuf, 0, rb, 0, N * 4);
                enc.copyBufferToBuffer(stBuf, E * 4, rb, N * 4, E * 4);
                if (P) enc.copyBufferToBuffer(probeBuf, 0, rb, (N + E) * 4, P * 4);
            }
            device.queue.submit([enc.finish()]);
            const t1 = performance.now();
            tick += n;
            const out = { ticks: n, tick, scale: lastScale, encodeMs: t1 - t0 };
            if (!read) { await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - t0; return out; }
            await rb.mapAsync(GPUMapMode.READ);
            const all = new Float32Array(rb.getMappedRange().slice(0));
            rb.unmap();
            freeReadbacks.push(rb);
            out.q = all.subarray(0, N);
            out.lineAcc = all.subarray(N, N + EL);
            out.partAcc = all.subarray(N + EL, N + E);
            out.iters = new Float32Array(1);
            out.probe = probes.map((_, i) => all.subarray(N + E + i * batchCap, N + E + i * batchCap + n));
            out.ms = performance.now() - t0;
            return out;
        }
        function setInput(index, on) {
            if (on) inputWords[index >> 5] |= 1 << (index & 31); else inputWords[index >> 5] &= ~(1 << (index & 31));
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        function setAllInputs(fn) {
            inputWords.fill(0);
            for (let i = 0; i < f.inputs; i++) if (fn(i)) inputWords[i >> 5] |= 1 << (i & 31);
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        const voltage = (out, n) => f.nodeC[n] > 0 ? out.q[n] / f.nodeC[n] : f.nodeFixed[n] * out.scale;
        const buffers = [qBuf, nodeBuf, elemBuf, stBuf, adjBuf, probeBuf, inputBuf, tickBuf];
        const destroy = () => { buffers.forEach(b => b.destroy()); freeReadbacks.forEach(b => b.destroy()); };
        const vramBytes = buffers.reduce((s, b) => s + b.size, 0);
        return { N, EL, EP, NC: 0, WG, batchCap, dt, vramBytes, solver: 'local',
            get tick() { return tick; }, runBatch, setInput, setAllInputs, voltage, destroy };
    }

    // ---------------------------------------------------------------- 配線 = 損失と遅延だけ（遅延線）
    // 配線は計算しない。接点（パッド・分岐・端）から接点までの 1 本を、次の値だけで表す。
    //   遅延 D [刻み]（長さ ÷ 伝搬速度。最低 1）、損失（1 回通るごとに掛ける係数）、入り口の通しやすさ y = 1 / Z0
    // 配線の両端は、相手の端が D 刻み前に送り出した波（× 損失）を受け取る。波は配線ごとのリング（長さ D + 1）に置く。
    // 1 刻み = ディスパッチ 1 回（1 スレッド = 接点のクラスタ 1 個）:
    //   届いた波を読む → 接点の電圧を解く（部品があればニュートン法）→ 送り出す波 = 電圧 − 届いた波 を書く
    // 読むスロットと書くスロットは必ず別（D >= 1）なので、配線の両端のスレッドは競合しない。
    // 配線をはさんだ接点は同じ刻みの中では影響し合わないので、クラスタは部品でつながる数ノードに収まる。

    // PacketSim.buildLineCircuit(pcb, { ...opt, chains: true }) の回路を平らな配列にする
    // 配線の入り口の通しやすさ y。遅延を刻みの整数倍 D に丸めると、配線の「コイル成分 × 容量」が (D ÷ 本当の遅延)² 倍になる。
    // それをどちらに割り振るかが alpha: 1 = 容量を保つ（コイル成分が増える）、0 = 特性インピーダンスを保つ、-1 = コイル成分を保つ（容量が増える）。
    // 'auto' = 基本は容量を保ち、両端の接点の容量（大きいほう。固定ノードは無限大）の budget 倍までなら容量を増やして、
    // そのぶんコイル成分を実物に近づける。パスコンのある電源の配線はコイル成分が実物どおりになり、信号の配線は容量が実物どおりになる
    function wireY(real, D, z0, dt, alpha, cA, cB, budget = 0.2) {
        if (alpha !== 'auto') return Math.pow(real / D, alpha) / z0;
        const yC = real / D / z0, yL = D / real / z0;
        // 容量を増やしてよいのは、パスコンのような大きな容量（1000 pF 以上）か電源につながる配線だけ。
        // 信号の接点（ゲートなど）で増やすと、切り替わりの時刻がずれる（100 ps 刻みで 35 ns 遅れた）
        const big = Math.max(cA, cB);
        return big >= 1000 ? Math.min(yL, yC + budget * big / dt) : yC;
    }
    // minD = 遅延の下限 [刻み]。シェーダーの中で sub 刻みまとめて回すときは minD >= sub にする
    function flattenWave(circuit, dt, alpha = 1, minD = 1) {
        const N = circuit.nodes.length;
        const wires = [], parts = [];
        circuit.elements.forEach((e, k) => (e.type === TYPE.LINE ? wires : parts).push(k));
        const f = {
            N, W: wires.length, EP: parts.length, inputs: circuit.switches.length, riseNs: circuit.riseNs,
            nodeC: new Float32Array(N), nodeFixed: new Float32Array(N), nodeIsFixed: new Uint8Array(N),
            wireA: new Uint32Array(wires.length), wireB: new Uint32Array(wires.length), wireD: new Uint32Array(wires.length),
            wireY: new Float32Array(wires.length), wireLoss: new Float32Array(wires.length),
            partType: new Uint32Array(parts.length), partA: new Uint32Array(parts.length),
            partB: new Uint32Array(parts.length), partG: new Uint32Array(parts.length),
            partP0: new Float32Array(parts.length), partP1: new Float32Array(parts.length),
        };
        circuit.nodes.forEach((n, k) => { f.nodeC[k] = n.c; f.nodeFixed[k] = n.fixed ?? 0; f.nodeIsFixed[k] = n.fixed === null ? 0 : 1; });
        const z0 = circuit.line.z0, v = circuit.line.v;
        wires.forEach((k, i) => {
            const e = circuit.elements[k];
            f.wireA[i] = e.from; f.wireB[i] = e.to;
            const real = e.len / (v * dt);                      // 本当の遅延 [刻み]
            f.wireD[i] = Math.max(minD, Math.round(real));
            // 遅延を刻みの整数倍に丸めても配線の容量（= 遅延 × y）が変わらないよう、y を合わせる。
            // 粗い刻みでは短い配線の遅延が 1 刻みに切り上がるので、そのままだと容量が何十倍にも増えてしまう
            const cOf = (n) => circuit.nodes[n].fixed === null ? circuit.nodes[n].c : Infinity;
            f.wireY[i] = wireY(real, f.wireD[i], z0, dt, alpha, cOf(e.from), cOf(e.to));
            f.wireLoss[i] = Math.exp(-e.r / (2 * z0));          // 直流抵抗による減衰（1 回通るごと）
        });
        parts.forEach((k, i) => {
            const e = circuit.elements[k];
            f.partType[i] = e.type; f.partA[i] = e.from; f.partB[i] = e.to; f.partG[i] = e.gate;
            if (e.type === TYPE.NMOS) { f.partP0[i] = e.vth; f.partP1[i] = e.k; }
            else if (e.type === TYPE.DIODE) { f.partP0[i] = e.is; f.partP1[i] = e.nvt; }
            else { f.partP0[i] = e.r; if (e.nc) f.partP1[i] = 1; }
        });
        f.ic = flattenIcs(circuit, parts);
        return f;
    }

    function tileWave(f, M) {
        const rep = (src, Ctor, add) => {
            const out = new Ctor(src.length * M);
            for (let m = 0; m < M; m++) {
                const o = m * src.length;
                if (add) for (let i = 0; i < src.length; i++) out[o + i] = src[i] + add(m, i);
                else out.set(src, o);
            }
            return out;
        };
        const node = (m) => m * f.N;
        return {
            N: f.N * M, W: f.W * M, EP: f.EP * M, inputs: f.inputs * M, riseNs: f.riseNs, copies: M, base: f,
            nodeC: rep(f.nodeC, Float32Array), nodeFixed: rep(f.nodeFixed, Float32Array), nodeIsFixed: rep(f.nodeIsFixed, Uint8Array),
            wireA: rep(f.wireA, Uint32Array, node), wireB: rep(f.wireB, Uint32Array, node), wireD: rep(f.wireD, Uint32Array),
            wireY: rep(f.wireY, Float32Array), wireLoss: rep(f.wireLoss, Float32Array),
            partType: rep(f.partType, Uint32Array),
            partA: rep(f.partA, Uint32Array, node), partB: rep(f.partB, Uint32Array, node),
            partG: rep(f.partG, Uint32Array, (m, i) => f.partType[i] === TYPE.NMOS ? m * f.N : f.partType[i] === TYPE.SWITCH ? m * f.inputs : 0),
            partP0: rep(f.partP0, Float32Array), partP1: rep(f.partP1, Float32Array),
        };
    }

    const wgslWave = (WG, K, SUB = 1, LEN = 2, R = 1, KE = 1, dbg = '', KN = 1, once = true, WQ = -1) => wgslCommon(WG) + /* wgsl */ `
@group(1) @binding(0) var<storage, read_write> vn: array<f32>;          // 接点の電圧 [V]
@group(1) @binding(1) var<storage, read> nodeInfo: array<vec4<f32>>;    // (容量 [pF], 固定電圧, プローブ番号 + 1, 固定なら 1)
// 配線の端の表。2 個で 1 つの端: (読む波の番号, 書く波の番号, 遅延 D [刻み], -)、(y = 1 / Z0, 損失, -, -)
@group(1) @binding(2) var<storage, read> ends: array<vec4<u32>>;
// 配線の中を進んでいる波。並べ方は「時刻が先」: ring[(刻み & MASK) * R + 波の番号]。
// 同じ刻みに全スレッドが書く場所が 1 か所に固まるので、書き込みが速い（配線ごとに並べると 10 倍以上遅い）
@group(1) @binding(3) var<storage, read_write> ring: array<f32>;
// [4c..4c+3] = (ノード一覧の位置, ノード数, 部品一覧の位置, 部品数)。ノード一覧は (ノード, 端の表の開始, 端の数) の 3 個組
@group(1) @binding(4) var<storage, read> cl: array<u32>;
@group(1) @binding(5) var<storage, read> part: array<vec4<u32>>;
@group(1) @binding(6) var<storage, read_write> acc: array<f32>;         // [0, EP): パケットの合計、[EP, EP + NC): 反復回数、以降: プローブ
@group(1) @binding(7) var<storage, read> inputs: array<u32>;

const K = ${K}u;
const MASK = ${LEN - 1}u;     // リングの長さ（2 のべき乗）- 1
const R = ${R}u;              // 波の数 = 配線の数 × 2
const KN = ${KN}u;            // 1 クラスタの配線の端の数の上限
const KE = ${KE}u;            // 1 クラスタの部品の数の上限
const SUB = ${SUB}u;         // 1 回のディスパッチで進める刻み数。シェーダーの中で回す
${wgslPartEval}
fn onehot(l: u32) -> vec3<f32> { return vec3<f32>(f32(l == 0u), f32(l == 1u), f32(l == 2u)); }
struct Ends { va: f32, vb: f32, vg: f32 }
// 部品の端の電圧。loc = 端ごとのクラスタ内の番号（0xff = 固定ノード）、fx = 固定ノードのときの電圧
fn partEnds(loc: u32, fx: vec3<f32>, v: ptr<function, array<f32, K>>) -> Ends {
    let la = loc & 0xffu;
    let lb = (loc >> 8u) & 0xffu;
    let lg = (loc >> 16u) & 0xffu;
    var en = Ends(fx.x, fx.y, fx.z);
    if (la < K) { en.va = (*v)[la]; }
    if (lb < K) { en.vb = (*v)[lb]; }
    if (lg < K) { en.vg = (*v)[lg]; }
    return en;
}

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let c = gid.y * ROWW + gid.x;
    if (c >= T.clusterCount) { return; }
    let ns = cl[4u * c];
    let n = cl[4u * c + 1u];
    let es = cl[4u * c + 2u];
    let ne = ${dbg === 'noparts' ? '0u' : 'cl[4u * c + 3u]'};
    let probeBase = T.partCount + T.clusterCount;

    var node: array<u32, K>;
    var e0: array<u32, K>;
    var ec: array<u32, K>;
    var cap: array<f32, K>;
    var slot: array<u32, K>;
    var ys: array<f32, K>;      // Σ y
    var ss: array<f32, K>;      // Σ 2·y·届いた波
    var vp: array<f32, K>;
    var v: array<f32, K>;
    var fixedNode = false;
    var eRd: array<u32, KN>;
    var eWr: array<u32, KN>;
    var eD: array<u32, KN>;
    var eNode: array<u32, KN>;
    var eY: array<f32, KN>;
    var eLoss: array<f32, KN>;
    var eIn: array<f32, KN>;    // この刻みに届いた波（損失をかけたあと）
    var eQ: array<f32, KN>;     // 接点から配線へ流れ出た電荷 [pC]（表示用）
    var nEnd = 0u;
    for (var i = 0u; i < n; i++) {
        let nd = cl[ns + 3u * i];
        let info = nodeInfo[nd];
        node[i] = nd; e0[i] = cl[ns + 3u * i + 1u]; ec[i] = cl[ns + 3u * i + 2u];
        cap[i] = info.x; slot[i] = u32(info.z);
        fixedNode = info.w > 0.0;
        var y = 0.0;
        for (var k = 0u; k < ec[i]; k++) {                  // 配線の端の表もレジスタに写す
            let h = ends[2u * (e0[i] + k)];
            let pp = bitcast<vec4<f32>>(ends[2u * (e0[i] + k) + 1u]);
            eRd[nEnd] = h.x; eWr[nEnd] = h.y; eD[nEnd] = h.z; eY[nEnd] = pp.x; eLoss[nEnd] = pp.y; eNode[nEnd] = i;
            nEnd++;
            y += pp.x;
        }
        ys[i] = y;
        v[i] = vn[nd];
        if (fixedNode) { v[i] = info.y * T.scale; }
    }
    // 部品の表もレジスタに写す。時間方向のループの中では、配線の波のほかは共有メモリを読み書きしない
    var pKind: array<u32, KE>;
    var pLoc: array<u32, KE>;
    var pPar: array<vec4<f32>, KE>;
    var pFix: array<vec3<f32>, KE>;
    var pOn: array<bool, KE>;
    var pQ: array<f32, KE>;
    var pV: array<vec3<f32>, KE>;   // 最後に式を評価したときの端の電圧
    var pC: array<vec4<f32>, KE>;   // そのときの (電流, 各端の傾き)
    for (var k = 0u; k < ne; k++) {
        let pe = cl[es + 2u * k];
        let h = part[2u * pe];
        pKind[k] = ${dbg === 'linear' ? '0u' : 'h.x'}; pLoc[k] = cl[es + 2u * k + 1u];
        pPar[k] = bitcast<vec4<f32>>(part[2u * pe + 1u]);
        var fx = vec3<f32>(nodeInfo[h.y].y, nodeInfo[h.z].y, 0.0);
        if (h.x == 1u) { fx.z = nodeInfo[h.w].y; }
        pFix[k] = fx * T.scale;
        if (h.x == 5u) { pFix[k].y = bitcast<f32>(h.w); }      // IC の端子: b 側の「電圧」の欄で一定の電流 i0 を渡す
        pOn[k] = h.x == 2u && ((inputs[h.w >> 5u] >> (h.w & 31u)) & 1u) == 1u;
        pQ[k] = 0.0;
    }
    var itMax = 0u;
    // ここから先は時間方向のループ。電圧はレジスタに持ったまま SUB 刻み進める。
    // 読む波は 遅延 D 刻み前に相手が書いたもので、D >= SUB だから、相手がこのディスパッチの中で書く値には触れない
    for (var sub = 0u; sub < SUB; sub++) {
    let tk = T.tick + sub;
    for (var i = 0u; i < n; i++) { ss[i] = 0.0; vp[i] = v[i]; }
    for (var e = 0u; e < nEnd; e++) {
        let w = eLoss[e] * ring[((tk - eD[e]) & MASK) * R + eRd[e]];
        eIn[e] = w;
        ss[eNode[e]] += 2.0 * eY[e] * w;
    }
    var it = 0u;
    if (ne == 0u) {
        // 部品のない接点: C·(v − vp) + dt·(Σy·v − Σ2y·w) = 0
        let den = cap[0] + T.dt * ys[0];
        if (!fixedNode && den > 0.0) { v[0] = (cap[0] * vp[0] + T.dt * ss[0]) / den; }
    } else {
${K === 3 && dbg === 'fast' ? `        // 接点 3 個までの専用の式（3×3 の行列を外積で直接解く）。結果は汎用の消去法と同じだが、
        // 計測では遅かったので既定では使わない（4 刻みまとめで 31 µs 対 16 µs）。opt.dbg = 'fast' で有効
        let cv = vec3<f32>(cap[0], cap[1], cap[2]) + 1e-4;      // 容量 0 の接点でも解けるように、ごく小さな容量を足す
        let ys3 = vec3<f32>(ys[0], ys[1], ys[2]);
        let ss3 = vec3<f32>(ss[0], ss[1], ss[2]);
        let vp3 = vec3<f32>(vp[0], vp[1], vp[2]);
        var vv = vec3<f32>(v[0], v[1], v[2]);
        let dg = cv + T.dt * ys3;
        loop {
            var F3 = cv * (vv - vp3) + T.dt * (ys3 * vv - ss3);
            var c0 = vec3<f32>(dg.x, 0.0, 0.0);                 // 行列の列
            var c1 = vec3<f32>(0.0, dg.y, 0.0);
            var c2 = vec3<f32>(0.0, 0.0, dg.z);
            for (var k = 0u; k < ne; k++) {
                let loc = pLoc[k];
                let ea = onehot(loc & 0xffu);                   // 固定ノードの端は 0 ベクトル（式にも行列にも入らない）
                let eb = onehot((loc >> 8u) & 0xffu);
                let eg = onehot((loc >> 16u) & 0xffu);
                let fx = pFix[k];
                let ev = vec3<f32>(fx.x * (1.0 - ea.x - ea.y - ea.z) + dot(ea, vv),
                                   fx.y * (1.0 - eb.x - eb.y - eb.z) + dot(eb, vv),
                                   fx.z * (1.0 - eg.x - eg.y - eg.z) + dot(eg, vv));
                let cu = partEval(pKind[k], pPar[k], ev.x, ev.y, ev.z, pOn[k]);
                pV[k] = ev;
                pC[k] = vec4<f32>(cu.i, cu.ga, cu.gb, cu.gg);
                let r = (ea - eb) * T.dt;
                let g = cu.ga * ea + cu.gb * eb + cu.gg * eg;
                F3 += r * cu.i;
                c0 += r * g.x; c1 += r * g.y; c2 += r * g.z;
            }
            let cr = cross(c1, c2);
            let x = vec3<f32>(dot(F3, cr), dot(c0, cross(F3, c2)), dot(c0, cross(c1, F3))) / dot(c0, cr);
            vv -= clamp(x, vec3<f32>(-T.maxStep), vec3<f32>(T.maxStep));
            let ax = abs(x);
            let m = max(ax.x, max(ax.y, ax.z));
            it++;
            if (${once ? 'm <= T.maxStep' : 'm < T.stepTol'} || it >= T.maxIt) { break; }
        }
        v[0] = vv.x; v[1] = vv.y; v[2] = vv.z;
` : `        var J: array<f32, ${K * K}>;
        var F: array<f32, K>;
        loop {
            for (var i = 0u; i < n; i++) {
                let ci = cap[i] + 1e-4;                     // 容量 0 の接点でも行列が解けるように、ごく小さな容量を足す
                F[i] = ci * (v[i] - vp[i]) + T.dt * (ys[i] * v[i] - ss[i]);
                for (var j = 0u; j < n; j++) { J[i * K + j] = 0.0; }
                J[i * K + i] = ci + T.dt * ys[i];
            }
            for (var k = 0u; k < ne; k++) {
                let loc = pLoc[k];
                let la = loc & 0xffu;
                let lb = (loc >> 8u) & 0xffu;
                let lg = (loc >> 16u) & 0xffu;
                let en = partEnds(loc, pFix[k], &v);
                let cu = partEval(pKind[k], pPar[k], en.va, en.vb, en.vg, pOn[k]);
                pV[k] = vec3<f32>(en.va, en.vb, en.vg);
                pC[k] = vec4<f32>(cu.i, cu.ga, cu.gb, cu.gg);
                let d = T.dt;
                if (la < K) {
                    F[la] += d * cu.i;
                    J[la * K + la] += d * cu.ga;
                    if (lb < K) { J[la * K + lb] += d * cu.gb; }
                    if (lg < K) { J[la * K + lg] += d * cu.gg; }
                }
                if (lb < K) {
                    F[lb] -= d * cu.i;
                    J[lb * K + lb] -= d * cu.gb;
                    if (la < K) { J[lb * K + la] -= d * cu.ga; }
                    if (lg < K) { J[lb * K + lg] -= d * cu.gg; }
                }
            }
            for (var col = 0u; col < ${dbg === 'diag' ? '0u' : 'n'}; col++) {
                var piv = col;
                var best = abs(J[col * K + col]);
                for (var r = col + 1u; r < n; r++) {
                    let a = abs(J[r * K + col]);
                    if (a > best) { best = a; piv = r; }
                }
                if (piv != col) {
                    for (var j = col; j < n; j++) { let t = J[col * K + j]; J[col * K + j] = J[piv * K + j]; J[piv * K + j] = t; }
                    let t = F[col]; F[col] = F[piv]; F[piv] = t;
                }
                let dd = J[col * K + col];
                for (var r = col + 1u; r < n; r++) {
                    let m = J[r * K + col] / dd;
                    if (m != 0.0) {
                        for (var j = col; j < n; j++) { J[r * K + j] -= m * J[col * K + j]; }
                        F[r] -= m * F[col];
                    }
                }
            }
            var step = 0.0;
            var clamped = false;
            for (var ii = 0u; ii < n; ii++) {
                let i = n - 1u - ii;
                var s = F[i];
                for (var j = i + 1u; j < ${dbg === 'diag' ? '0u' : 'n'}; j++) { s -= J[i * K + j] * F[j]; }
                F[i] = s / J[i * K + i];
            }
            for (var i = 0u; i < n; i++) {
                let x = clamp(F[i], -T.maxStep, T.maxStep);
                v[i] -= x;
                step = max(step, abs(x));
                clamped = clamped || abs(F[i]) > T.maxStep;
            }
            it++;
            // 1 刻みに式の評価は 1 回が基本（前の刻みの電圧で傾きを取って 1 回解く）。
            // 修正量が上限 maxStep に当たったときだけ、当たらなくなるまで繰り返す（スイッチを押した瞬間など、まれ）
            if (${once ? '!clamped' : 'step < T.stepTol'} || it >= T.maxIt) { break; }
        }
`}
        // 表示用: 部品を通った電荷。式は評価し直さず、最後の評価の電流と傾きから出す（解いた式と同じ電流なので、電荷の収支が合う）
        for (var k = 0u; k < ${dbg === 'nocharge' ? '0u' : 'ne'}; k++) {
            let en = partEnds(pLoc[k], pFix[k], &v);
            let dv = vec3<f32>(en.va, en.vb, en.vg) - pV[k];
            pQ[k] += (pC[k].x + dot(pC[k].yzw, dv)) * T.dt;
        }
    }
    // 配線へ送り出す波を書く
    for (var e = 0u; e < nEnd; e++) {
        ring[(tk & MASK) * R + eWr[e]] = v[eNode[e]] - eIn[e];
        ${WQ >= 0 ? 'eQ[e] += eY[e] * (v[eNode[e]] - 2.0 * eIn[e]) * T.dt;' : ''}
    }
    for (var i = 0u; i < n; i++) {                          // プローブは毎刻み書く（数が少ないので軽い）
        if (slot[i] > 0u) { acc[probeBase + (slot[i] - 1u) * T.batchCap + T.tickInBatch * SUB + sub] = v[i]; }
    }
    itMax = max(itMax, it);
    }
    for (var k = 0u; k < ne; k++) { acc[cl[es + 2u * k]] += pQ[k]; }
    ${WQ >= 0 ? `for (var e = 0u; e < nEnd; e++) { acc[${WQ}u + eWr[e]] += eQ[e]; }` : ''}
    // 電圧を確定する（ディスパッチの終わりに 1 回だけ）
    for (var i = 0u; i < n; i++) {
        vn[node[i]] = v[i];
    }
    acc[T.partCount + c] = max(acc[T.partCount + c], f32(itMax));
}
`;

    // 遅延線の版を GPU に載せる。f は flattenWave / tileWave の結果
    // opt.once = 式の評価を 1 刻みに 1 回にする。既定は使わない（収束するまで反復する）。
    // SR フリップフロップの 100 ps 刻みでは試験の値が合ったが、D-FF の基板では High が 6〜8 V まで上がり続けた（電源 5 V を超える）。
    // 1 ns 刻みでは SR でも落ち着かない（High が 5.9〜6.1 V で揺れ続ける）
    // opt.sub = 1 回のディスパッチで進める刻み数（シェーダーの中で回す。gpudaw と同じ形）。すべての配線の遅延が sub 刻み以上であること。
    // runBatch(n) の n は刻み数（sub の倍数に切り上げる）
    async function createWave(device, f, opt = {}) {
        analogGuard(f, 'createWave');
        const dt = opt.dt, WG = opt.wg ?? 64, K = opt.K ?? 8, batchCap = opt.batchCap ?? 1024;
        const maxIt = opt.maxIt ?? 30, stepTol = opt.stepTol ?? 1e-5, maxStep = opt.maxStep ?? 0.5;
        const probes = opt.probes ?? [];
        const SUB = opt.sub ?? 1;
        for (let w = 0; w < f.W; w++) if (f.wireD[w] < SUB) throw new Error(`配線 ${w} の遅延 ${f.wireD[w]} 刻みが sub = ${SUB} より短い`);
        const { N, W, EP } = f;
        // 部品でつながるクラスタ（浮いた接点）。buildClusters は nodeC > 0 を「浮いている」とみなすので、その形で渡す
        const floatC = new Float32Array(N);
        for (let n = 0; n < N; n++) floatC[n] = f.nodeIsFixed[n] ? 0 : 1;
        const base = buildClusters({ ...f, nodeC: floatC }, K);
        // 配線の端の表（ノードごとにまとめる）とリング
        const endCount = new Uint32Array(N), endStart = new Uint32Array(N + 1);
        for (let w = 0; w < W; w++) { endCount[f.wireA[w]]++; endCount[f.wireB[w]]++; }
        for (let n = 0; n < N; n++) endStart[n + 1] = endStart[n] + endCount[n];
        const ends = new Uint32Array(Math.max(1, 2 * W) * 8), endsF = new Float32Array(ends.buffer);
        const fill = new Uint32Array(N);
        let maxD = 1;
        for (let w = 0; w < W; w++) maxD = Math.max(maxD, f.wireD[w]);
        let LEN = 2;
        while (LEN < maxD + SUB) LEN *= 2;      // リングの長さ。いちばん長い遅延 + まとめて回す刻み数 が入る 2 のべき乗
        const R = Math.max(1, 2 * W), ringLen = LEN * R;
        for (let w = 0; w < W; w++) {
            const ra = 2 * w, rb = 2 * w + 1;       // ra = A が送り出す波、rb = B が送り出す波
            for (const [n, read, write] of [[f.wireA[w], rb, ra], [f.wireB[w], ra, rb]]) {
                const o = 8 * (endStart[n] + fill[n]++);
                ends[o] = read; ends[o + 1] = write; ends[o + 2] = f.wireD[w];
                endsF[o + 4] = f.wireY[w]; endsF[o + 5] = f.wireLoss[w];
            }
        }
        // クラスタの表を作り直す: ノード一覧を 3 個組にし、配線のつながる固定ノードを 1 個だけのクラスタとして足す
        const fixedWithWire = [];
        for (let n = 0; n < N; n++) if (f.nodeIsFixed[n] && endCount[n]) fixedWithWire.push(n);
        const NC = base.NC + fixedWithWire.length;
        let nodeTotal = 0, elemTotal = 0;
        for (let c = 0; c < base.NC; c++) { nodeTotal += base.cl[4 * c + 1]; elemTotal += base.cl[4 * c + 3]; }
        const cl = new Uint32Array(4 * NC + 3 * (nodeTotal + fixedWithWire.length) + 2 * elemTotal);
        let pos = 4 * NC;
        const putNodes = (c, list) => {
            cl[4 * c] = pos; cl[4 * c + 1] = list.length;
            for (const n of list) { cl[pos++] = n; cl[pos++] = endStart[n]; cl[pos++] = endCount[n]; }
        };
        // クラスタを「部品の数、ノードの数」の順に並べる。GPU は 32 スレッドの組が同じ命令を同時に実行するので、
        // 同じ形のクラスタが隣り合うと、配線だけの接点の組は行列の計算を丸ごと飛ばせる（opt.sort = true で並べる。計測では並べないほうが速かったので既定は元の順: 17.4 対 20.1 µs）
        const items = [];
        for (let c = 0; c < base.NC; c++) items.push({ nodes: base.cl.subarray(base.cl[4 * c], base.cl[4 * c] + base.cl[4 * c + 1]), es: base.cl[4 * c + 2], ne: base.cl[4 * c + 3] });
        for (const n of fixedWithWire) items.push({ nodes: [n], es: 0, ne: 0 });
        if (opt.sort ?? false) items.sort((x, y) => x.ne - y.ne || x.nodes.length - y.nodes.length);
        items.forEach((it, c) => putNodes(c, it.nodes));
        items.forEach((it, c) => {
            cl[4 * c + 2] = pos; cl[4 * c + 3] = it.ne;
            cl.set(base.cl.subarray(it.es, it.es + 2 * it.ne), pos);
            pos += 2 * it.ne;
        });

        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage, mappedAtCreation: true });
            new data.constructor(b.getMappedRange(0, data.byteLength)).set(data);
            b.unmap();
            return b;
        };
        const nodeInfo = new Float32Array(N * 4);
        for (let n = 0; n < N; n++) { nodeInfo[4 * n] = f.nodeC[n]; nodeInfo[4 * n + 1] = f.nodeFixed[n]; nodeInfo[4 * n + 3] = f.nodeIsFixed[n]; }
        probes.forEach((n, i) => { nodeInfo[4 * n + 2] = i + 1; });
        const part = new Uint32Array(Math.max(1, EP) * 8), partF = new Float32Array(part.buffer);
        for (let p = 0; p < EP; p++) {
            part[8 * p] = f.partType[p]; part[8 * p + 1] = f.partA[p]; part[8 * p + 2] = f.partB[p]; part[8 * p + 3] = f.partG[p];
            partF[8 * p + 4] = f.partP0[p]; partF[8 * p + 5] = f.partP1[p];
        }
        // opt.wireCharge = true なら、配線の端ごとに「接点から配線へ流れ出た電荷」も読み戻す（out.wireQ[2w] = 配線 w の A 端、[2w + 1] = B 端。バッチの合計）
        const wqBase = EP + NC + probes.length * batchCap;
        const accLen = wqBase + (opt.wireCharge ? 2 * W : 0);
        const inputWords = new Uint32Array(Math.max(1, Math.ceil(f.inputs / 32)));
        const vBuf = buf(opt.initV ? Float32Array.from(opt.initV) : new Float32Array(N), S | SRC | DST);
        const nodeBuf = buf(nodeInfo, S);
        const endsBuf = buf(ends, S);
        // 途中の状態から始める（刻みを変えて作り直すとき）: opt.initV = 接点の電圧、opt.initQ = 配線の端ごとの「接点から配線へ流れ出る電流 [mA]」。
        // 配線の中の波は、その電圧と電流が続いている状態（送り出す波 = (v + i / y) / 2）で埋める
        const ring0 = new Float32Array(Math.max(1, ringLen));
        if (opt.initV) {
            for (let w = 0; w < W; w++) {
                const y = f.wireY[w];
                const a = (opt.initV[f.wireA[w]] + (opt.initQ ? opt.initQ[2 * w] / y : 0)) / 2;
                const b = (opt.initV[f.wireB[w]] + (opt.initQ ? opt.initQ[2 * w + 1] / y : 0)) / 2;
                for (let k = 0; k < LEN; k++) { ring0[k * R + 2 * w] = a; ring0[k * R + 2 * w + 1] = b; }
            }
        }
        const ringBuf = buf(ring0, S | SRC);
        const clBuf = buf(cl, S);
        const partBuf = buf(part, S);
        const accBuf = buf(new Float32Array(accLen), S | SRC | DST);
        const inputBuf = buf(inputWords, S | DST);
        const align = device.limits.minUniformBufferOffsetAlignment;
        const TICK_BYTES = 48;
        const tickBuf = device.createBuffer({ size: batchCap * align, usage: GPUBufferUsage.UNIFORM | DST });
        const tickData = new ArrayBuffer(batchCap * align);
        const tu = new Uint32Array(tickData), tf = new Float32Array(tickData);
        for (let k = 0; k < batchCap; k++) {
            const o = k * align / 4;
            tu[o] = N; tu[o + 1] = W; tu[o + 2] = NC; tu[o + 3] = EP; tu[o + 4] = k; tu[o + 5] = batchCap; tu[o + 6] = maxIt;
            tf[o + 8] = dt; tf[o + 9] = 1; tf[o + 10] = stepTol; tf[o + 11] = maxStep;
        }
        const C = GPUShaderStage.COMPUTE;
        const tickLayout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: TICK_BYTES } }] });
        const layout = device.createBindGroupLayout({ entries: [1, 0, 0, 1, 0, 0, 1, 0].map((t, i) => (
            { binding: i, visibility: C, buffer: { type: t ? 'storage' : 'read-only-storage' } })) });
        const tickGroup = device.createBindGroup({ layout: tickLayout, entries: [{ binding: 0, resource: { buffer: tickBuf, size: TICK_BYTES } }] });
        const group = device.createBindGroup({ layout, entries: [vBuf, nodeBuf, endsBuf, ringBuf, clBuf, partBuf, accBuf, inputBuf]
            .map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const pipeline = await device.createComputePipelineAsync({
            layout: device.createPipelineLayout({ bindGroupLayouts: [tickLayout, layout] }),
            compute: { module: await compile(device, wgslWave(WG, K, SUB, LEN, R, items.reduce((m, it) => Math.max(m, it.ne), 1), opt.dbg ?? '', items.reduce((m, it) => Math.max(m, Array.from(it.nodes).reduce((a, n) => a + endCount[n], 0)), 1), opt.once ?? false, opt.wireCharge ? wqBase : -1), 'wave'), entryPoint: 'main' } });
        const g = Math.ceil(NC / WG);
        const groups = g <= ROW_GROUPS ? [g, 1] : [ROW_GROUPS, Math.ceil(g / ROW_GROUPS)];
        // IC があれば、刻みごとに接点のパスの前で IC の中身を進める（sub > 1 のときは、まとめた刻みの頭で 1 回だけ）
        const icPass = f.ic?.NI ? await createIcPass(device, f, 'wave', WG, tickLayout, vBuf, nodeBuf, partBuf, opt.icDbg, opt.initIc) : null;

        const rbBytes = (N + accLen) * 4;
        const freeReadbacks = [];
        let tick = 0, lastScale = 1;
        const t0Ns = opt.t0Ns ?? 0;     // 電源投入からここまでに経った時間（途中の状態から始めるとき）
        const scaleAt = (t) => f.riseNs > 0 ? Math.min(1, (t0Ns + (t + 1) * dt) / f.riseNs) : 1;

        async function runBatch(n, { read = true } = {}) {
            n = Math.ceil(n / SUB);                     // n は刻み数で受けて、ディスパッチの数に直す（SUB の倍数に切り上げ）
            if (n * SUB > batchCap) throw new Error(`n = ${n * SUB} が batchCap = ${batchCap} を超えています`);
            const t0 = performance.now();
            for (let k = 0; k < n; k++) { const o = k * align / 4; tu[o + 7] = tick + k * SUB; tf[o + 9] = scaleAt(tick + k * SUB + SUB - 1); }
            lastScale = scaleAt(tick + n * SUB - 1);
            device.queue.writeBuffer(tickBuf, 0, tickData, 0, n * align);
            const enc = device.createCommandEncoder();
            enc.clearBuffer(accBuf, 0, (EP + NC) * 4);
            if (opt.wireCharge && W) enc.clearBuffer(accBuf, wqBase * 4, 2 * W * 4);
            const pass = enc.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(1, group);
            for (let k = 0; k < n; k++) {
                pass.setBindGroup(0, tickGroup, [k * align]);
                if (icPass) { icPass.run(pass); pass.setPipeline(pipeline); pass.setBindGroup(1, group); }
                pass.dispatchWorkgroups(groups[0], groups[1]);
            }
            pass.end();
            let rb = null;
            if (read) {
                rb = freeReadbacks.pop() ?? device.createBuffer({ size: rbBytes, usage: DST | GPUBufferUsage.MAP_READ });
                enc.copyBufferToBuffer(vBuf, 0, rb, 0, N * 4);
                enc.copyBufferToBuffer(accBuf, 0, rb, N * 4, accLen * 4);
            }
            device.queue.submit([enc.finish()]);
            const t1 = performance.now();
            tick += n * SUB;
            const out = { ticks: n * SUB, tick, scale: lastScale, encodeMs: t1 - t0 };
            if (!read) { await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - t0; return out; }
            await rb.mapAsync(GPUMapMode.READ);
            const all = new Float32Array(rb.getMappedRange().slice(0));
            rb.unmap();
            freeReadbacks.push(rb);
            out.v = all.subarray(0, N);
            out.partAcc = all.subarray(N, N + EP);
            out.iters = all.subarray(N + EP, N + EP + NC);
            out.probe = probes.map((_, i) => all.subarray(N + EP + NC + i * batchCap, N + EP + NC + i * batchCap + n * SUB));
            if (opt.wireCharge) out.wireQ = all.subarray(N + wqBase, N + wqBase + 2 * W);
            out.ms = performance.now() - t0;
            return out;
        }
        function setInput(index, on) {
            if (on) inputWords[index >> 5] |= 1 << (index & 31); else inputWords[index >> 5] &= ~(1 << (index & 31));
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        function setAllInputs(fn) {
            inputWords.fill(0);
            for (let i = 0; i < f.inputs; i++) if (fn(i)) inputWords[i >> 5] |= 1 << (i & 31);
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        const voltage = (out, n) => out.v[n];
        const buffers = [vBuf, nodeBuf, endsBuf, ringBuf, clBuf, partBuf, accBuf, inputBuf, tickBuf, ...(icPass?.buffers ?? [])];
        const destroy = () => { buffers.forEach(b => b.destroy()); freeReadbacks.forEach(b => b.destroy()); };
        const vramBytes = buffers.reduce((s, b) => s + b.size, 0);
        return { N, W, EP, NC, withParts: base.withParts, maxNodes: base.maxNodes, ringLen, WG, K, SUB, batchCap, dt, vramBytes, solver: 'wave',
            readIcState: async (full = false) => icPass ? icPass.read(full) : null, icExt: f.ic?.ext ?? [],
            writeIcState: (off, data) => { if (icPass) icPass.write(off, data); },
            get tick() { return tick; }, runBatch, setInput, setAllInputs, voltage, destroy };
    }

    // ---------------------------------------------------------------- デバイス = 関数（行列なし）
    // 配線だけでなく部品も「届いた波 → 送り出す波」で扱う。部品の端子と接点の間に、遅延 1 刻みの短い配線（部品の足）を置く。
    //   接点: 届いた波を足して割るだけ（式 1 つ）。 C·(v − vp) + dt·Σ y·(v − 2w) = 0
    //   部品: 端子に届いた波 a から、流れる電流 i を 1 つ決める関数。端子の電圧は v = 2a ∓ i / y、送り出す波は v − a
    //         抵抗・スイッチは式 1 つ。LED・NMOS は未知数 1 つ（i）を二分法 + ニュートン法で決める
    // 1 刻み = ディスパッチ 1 回。1 スレッド = 接点 1 個 または 部品 1 個。クラスタも行列もない。
    // 落ち着いた状態では波のやり取りが釣り合うので、直流の電圧・電流は正しく出る。
    const wgslPort = (WG) => wgslCommon(WG) + /* wgsl */ `
@group(1) @binding(0) var<storage, read_write> vn: array<f32>;          // 接点の電圧 [V]
@group(1) @binding(1) var<storage, read> nodeInfo: array<vec4<f32>>;    // (容量 [pF], 固定電圧, プローブ番号 + 1, 固定なら 1)
@group(1) @binding(2) var<storage, read> nodeRange: array<vec2<u32>>;   // 接点につながる端の (開始, 数)
@group(1) @binding(3) var<storage, read> ends: array<vec4<u32>>;        // 2 個で 1 つの端: (読む位置, 書く位置, リングの長さ, -)、(y, 損失, 先読みの量, -)
@group(1) @binding(4) var<storage, read_write> ring: array<f32>;        // 配線と足の中を進んでいる波
// 4 個で 1 部品: (種類, 入力番号, -, -)、(p0, p1, -, -)、(A の読む位置, A の書く位置, B の読む位置, B の書く位置)、(G の読む位置, G の書く位置, yA, yB)
@group(1) @binding(5) var<storage, read> pt: array<vec4<u32>>;
@group(1) @binding(6) var<storage, read_write> acc: array<f32>;         // [0, EP): 部品を通った電荷の合計、以降: プローブ
@group(1) @binding(7) var<storage, read> inputs: array<u32>;
${wgslPartEval}
// 端に届いた波。リングの長さは 遅延 + 2 で、いちばん新しい値（遅延 D 刻み前に相手が書いたもの）とその 1 つ前が読める。
// lead > 0 なら、変化の向きに lead 刻みぶん先読みする（遅れの補正）。部品の足の「1 刻みの遅れ」は実物には無い遅れで、
// 刻みが粗いと大きなコイルに見える。先読みはそれと逆向きに効く。落ち着けば 2 つの値が同じになるので、直流はずれない
fn incoming(h: vec4<u32>, lead: f32) -> f32 {
    let w1 = ring[h.x + (T.tick + 2u) % h.z];
    if (lead == 0.0) { return w1; }
    return w1 + lead * (w1 - ring[h.x + (T.tick + 1u) % h.z]);
}
fn leadIn(base: u32) -> f32 {      // 部品の足（リングの長さ 3）に届いた波。T.stepTol = 先読みの量
    let w1 = ring[base + (T.tick + 2u) % 3u];
    return w1 + T.stepTol * (w1 - ring[base + (T.tick + 1u) % 3u]);
}

@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let idx = gid.y * ROWW + gid.x;
    if (idx < T.nodeCount) {                                // ---- 接点
        let info = nodeInfo[idx];
        let rg = nodeRange[idx];
        var y = 0.0;
        var s = 0.0;
        for (var k = 0u; k < rg.y; k++) {
            let h = ends[2u * (rg.x + k)];
            let pp = bitcast<vec4<f32>>(ends[2u * (rg.x + k) + 1u]);
            y += pp.x;
            s += 2.0 * pp.x * pp.y * incoming(h, pp.z);
        }
        let vp = vn[idx];
        var v = vp;
        let den = info.x + T.dt * y;
        if (info.w > 0.0) { v = info.y * T.scale; }
        else if (den > 0.0) { v = (info.x * vp + T.dt * s) / den; }
        vn[idx] = v;
        for (var k = 0u; k < rg.y; k++) {
            let h = ends[2u * (rg.x + k)];
            let pp = bitcast<vec4<f32>>(ends[2u * (rg.x + k) + 1u]);
            ring[h.y + T.tick % h.z] = v - pp.y * incoming(h, pp.z);
        }
        let slot = u32(info.z);
        if (slot > 0u) { acc[T.partCount + (slot - 1u) * T.batchCap + T.tickInBatch] = v; }
        return;
    }
    let p = idx - T.nodeCount;                              // ---- 部品
    if (p >= T.partCount || T.maxIt == 1u) { return; }      // maxIt は計測用の切り替え（1 = 部品を計算しない、2 = LED と NMOS を解かない）
    let hd = pt[4u * p];
    let prm = bitcast<vec4<f32>>(pt[4u * p + 1u]);
    let io = pt[4u * p + 2u];
    let gy = pt[4u * p + 3u];
    let rs = (T.tick + 2u) % 3u;                            // 前の刻みに自分が書いたスロット
    let ws = T.tick % 3u;
    let aA = leadIn(io.x);
    let aB = leadIn(io.z);
    let va = 2.0 * aA;                                      // 電流 0 のときの端子の電圧
    let vb = 2.0 * aB;
    let ka = 1.0 / bitcast<f32>(gy.z);
    let kb = 1.0 / bitcast<f32>(gy.w);
    let ks = ka + kb;
    var i = 0.0;                                            // A → B の電流 [mA]
    if (hd.x == 0u || hd.x == 2u) {
        if (hd.x == 0u || ((inputs[hd.y >> 5u] >> (hd.y & 31u)) & 1u) == 1u) { i = (va - vb) / (prm.x + ks); }
    } else {
        var vg = 0.0;
        if (hd.x == 1u) {
            let aG = leadIn(gy.x);
            vg = 2.0 * aG;                                  // ゲートは電流が流れないので、届いた波をそのまま返す
            ring[gy.y + ws] = aG;
        }
        let sg = select(-1.0, 1.0, va >= vb);               // x = 電圧の高い側から低い側へ流れる電流（0 以上）
        let x0 = max(0.0, sg * partEval(hd.x, prm, va, vb, vg, false).i);
        var x = x0;
        if (x0 > 0.0 && T.maxIt != 2u) {
            var lo = 0.0;
            var hi = min(x0, abs(va - vb) / ks);            // 解は x0 以下、かつ端子間の電圧差をなくす電流以下
            for (var it = 0u; it < 6u; it++) {
                let mid = 0.5 * (lo + hi);
                let c = partEval(hd.x, prm, va - sg * mid * ka, vb + sg * mid * kb, vg, false);
                if (mid - sg * c.i > 0.0) { hi = mid; } else { lo = mid; }
            }
            x = 0.5 * (lo + hi);
            for (var it = 0u; it < 2u; it++) {
                let c = partEval(hd.x, prm, va - sg * x * ka, vb + sg * x * kb, vg, false);
                x = clamp(x - (x - sg * c.i) / (1.0 + c.ga * ka - c.gb * kb), lo, hi);
            }
        }
        i = sg * x;
    }
    // 送り出す波は、前の刻みに送った波と混ぜてなまらせる（T.maxStep = 混ぜる割合）。刻みが粗いと部品の足が
    // 実物よりずっと大きなコイルに見えて行き過ぎるので、それを抑える。落ち着けば前回と同じ波になるので、直流はずれない
    ring[io.y + ws] = mix(va - i * ka - aA, ring[io.y + rs], T.maxStep);
    ring[io.w + ws] = mix(vb + i * kb - aB, ring[io.w + rs], T.maxStep);
    acc[p] += i * T.dt;
}
`;

    // デバイス = 関数の版を GPU に載せる。f は flattenWave / tileWave の結果。
    // opt.leadC [pF]: 部品の足 1 本の容量（足の通しやすさ y = leadC / dt）。opt.leadY を指定すればそれを使う
    async function createPort(device, f, opt = {}) {
        analogGuard(f, 'createPort');
        const dt = opt.dt, WG = opt.wg ?? 64, batchCap = opt.batchCap ?? 1024;
        const leadY = opt.leadY ?? (opt.leadC ?? 1) / dt;
        const damp = opt.damp ?? 0;      // 部品が送り出す波をなまらせる割合（0 = なまらせない）
        const probes = opt.probes ?? [];
        const { N, W, EP } = f;
        // 端の数: 配線は両端、部品は端子ごと（NMOS は 3、ほかは 2）
        const endCount = new Uint32Array(N), endStart = new Uint32Array(N + 1);
        for (let w = 0; w < W; w++) { endCount[f.wireA[w]]++; endCount[f.wireB[w]]++; }
        for (let p = 0; p < EP; p++) { endCount[f.partA[p]]++; endCount[f.partB[p]]++; if (f.partType[p] === TYPE.NMOS) endCount[f.partG[p]]++; }
        for (let n = 0; n < N; n++) endStart[n + 1] = endStart[n] + endCount[n];
        const total = endStart[N];
        const ends = new Uint32Array(Math.max(1, total) * 8), endsF = new Float32Array(ends.buffer);
        const fill = new Uint32Array(N);
        const lead = opt.lead ?? 0;     // 部品の足の遅れを打ち消す先読みの量（刻み）。0 = 補正なし
        const putEnd = (n, read, write, len, y, loss, ahead = 0) => {
            const o = 8 * (endStart[n] + fill[n]++);
            ends[o] = read; ends[o + 1] = write; ends[o + 2] = len; endsF[o + 4] = y; endsF[o + 5] = loss; endsF[o + 6] = ahead;
        };
        let ringLen = 0;
        for (let w = 0; w < W; w++) {
            const len = f.wireD[w] + 2, ra = ringLen, rb = ringLen + len;
            ringLen += 2 * len;
            putEnd(f.wireA[w], rb, ra, len, f.wireY[w], f.wireLoss[w]);
            putEnd(f.wireB[w], ra, rb, len, f.wireY[w], f.wireLoss[w]);
        }
        const pt = new Uint32Array(Math.max(1, EP) * 16), ptF = new Float32Array(pt.buffer);
        const leadRing = (n, y) => {    // 足 1 本: [接点が送る波, 部品が送る波] 各 3 スロット。返り値 = 部品から見た (読む位置, 書く位置)
            const nodeOut = ringLen, partOut = ringLen + 3;
            ringLen += 6;
            putEnd(n, partOut, nodeOut, 3, y, 1, lead);
            return [nodeOut, partOut];
        };
        // 足の通しやすさ y を部品ごとに決める（opt.match = true のとき）。
        // 足は「遅延 1 刻みの配線」なので、容量 = dt·y、インダクタンス = dt / y で、両方を同時に小さくはできない。
        // そこで、足のインピーダンス（1 / y）を部品自身の抵抗の半分に合わせる。こうすると波が部品で跳ね返らず、行き過ぎが出ない。
        // 抵抗の小さい部品（スイッチ、導通したトランジスタ）は容量が大きくなりすぎるので、足 1 本の容量を cMax [pF] までに抑える
        const cMax = opt.cMax ?? 20, yMax = cMax / dt;
        const onOhm = (p) => f.partType[p] === TYPE.NMOS ? 1 / (f.partP1[p] * 2.5)         // 導通時のおおよその抵抗 [kΩ]
            : f.partType[p] === TYPE.DIODE ? 0.02 : f.partP0[p];
        const partY = (p) => opt.match ? Math.min(yMax, Math.max(leadY, 2 / onOhm(p))) : leadY;
        for (let p = 0; p < EP; p++) {
            const o = 16 * p, t = f.partType[p];
            pt[o] = t; pt[o + 1] = t === TYPE.SWITCH ? f.partG[p] : 0;
            ptF[o + 4] = f.partP0[p]; ptF[o + 5] = f.partP1[p];
            const y = partY(p);
            pt.set([...leadRing(f.partA[p], y), ...leadRing(f.partB[p], y)], o + 8);
            if (t === TYPE.NMOS) pt.set(leadRing(f.partG[p], leadY), o + 12);
            ptF[o + 14] = y; ptF[o + 15] = y;
        }
        const nodeRange = new Uint32Array(N * 2);
        for (let n = 0; n < N; n++) { nodeRange[2 * n] = endStart[n]; nodeRange[2 * n + 1] = endCount[n]; }
        const nodeInfo = new Float32Array(N * 4);
        for (let n = 0; n < N; n++) { nodeInfo[4 * n] = f.nodeC[n]; nodeInfo[4 * n + 1] = f.nodeFixed[n]; nodeInfo[4 * n + 3] = f.nodeIsFixed[n]; }
        probes.forEach((n, i) => { nodeInfo[4 * n + 2] = i + 1; });

        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage, mappedAtCreation: true });
            new data.constructor(b.getMappedRange(0, data.byteLength)).set(data);
            b.unmap();
            return b;
        };
        const accLen = Math.max(1, EP + probes.length * batchCap);
        const inputWords = new Uint32Array(Math.max(1, Math.ceil(f.inputs / 32)));
        const vBuf = buf(new Float32Array(N), S | SRC | DST);
        const bufs = [vBuf, buf(nodeInfo, S), buf(nodeRange, S), buf(ends, S), buf(new Float32Array(Math.max(1, ringLen)), S | SRC),
            buf(pt, S), buf(new Float32Array(accLen), S | SRC | DST), buf(inputWords, S | DST)];
        const accBuf = bufs[6], inputBuf = bufs[7];
        const align = device.limits.minUniformBufferOffsetAlignment;
        const TICK_BYTES = 48;
        const tickBuf = device.createBuffer({ size: batchCap * align, usage: GPUBufferUsage.UNIFORM | DST });
        const tickData = new ArrayBuffer(batchCap * align);
        const tu = new Uint32Array(tickData), tf = new Float32Array(tickData);
        for (let k = 0; k < batchCap; k++) {
            const o = k * align / 4;
            tu[o] = N; tu[o + 1] = W; tu[o + 3] = EP; tu[o + 4] = k; tu[o + 5] = batchCap; tu[o + 6] = opt.profile ?? 0;
            tf[o + 8] = dt; tf[o + 9] = 1; tf[o + 10] = lead; tf[o + 11] = damp;
        }
        const C = GPUShaderStage.COMPUTE;
        const tickLayout = device.createBindGroupLayout({ entries: [
            { binding: 0, visibility: C, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: TICK_BYTES } }] });
        const layout = device.createBindGroupLayout({ entries: [1, 0, 0, 0, 1, 0, 1, 0].map((t, i) => (
            { binding: i, visibility: C, buffer: { type: t ? 'storage' : 'read-only-storage' } })) });
        const tickGroup = device.createBindGroup({ layout: tickLayout, entries: [{ binding: 0, resource: { buffer: tickBuf, size: TICK_BYTES } }] });
        const group = device.createBindGroup({ layout, entries: bufs.map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const pipeline = await device.createComputePipelineAsync({
            layout: device.createPipelineLayout({ bindGroupLayouts: [tickLayout, layout] }),
            compute: { module: await compile(device, wgslPort(WG), 'port'), entryPoint: 'main' } });
        const g = Math.ceil((N + EP) / WG);
        const groups = g <= ROW_GROUPS ? [g, 1] : [ROW_GROUPS, Math.ceil(g / ROW_GROUPS)];

        const rbBytes = (N + accLen) * 4;
        const freeReadbacks = [];
        let tick = 0, lastScale = 1;
        const scaleAt = (t) => f.riseNs > 0 ? Math.min(1, (t + 1) * dt / f.riseNs) : 1;
        async function runBatch(n, { read = true } = {}) {
            if (n > batchCap) throw new Error(`n = ${n} が batchCap = ${batchCap} を超えています`);
            const t0 = performance.now();
            for (let k = 0; k < n; k++) { const o = k * align / 4; tu[o + 7] = tick + k; tf[o + 9] = scaleAt(tick + k); }
            lastScale = scaleAt(tick + n - 1);
            device.queue.writeBuffer(tickBuf, 0, tickData, 0, n * align);
            const enc = device.createCommandEncoder();
            if (EP) enc.clearBuffer(accBuf, 0, EP * 4);
            const pass = enc.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(1, group);
            for (let k = 0; k < n; k++) {
                pass.setBindGroup(0, tickGroup, [k * align]);
                pass.dispatchWorkgroups(groups[0], groups[1]);
            }
            pass.end();
            let rb = null;
            if (read) {
                rb = freeReadbacks.pop() ?? device.createBuffer({ size: rbBytes, usage: DST | GPUBufferUsage.MAP_READ });
                enc.copyBufferToBuffer(vBuf, 0, rb, 0, N * 4);
                enc.copyBufferToBuffer(accBuf, 0, rb, N * 4, accLen * 4);
            }
            device.queue.submit([enc.finish()]);
            const t1 = performance.now();
            tick += n;
            const out = { ticks: n, tick, scale: lastScale, encodeMs: t1 - t0 };
            if (!read) { await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - t0; return out; }
            await rb.mapAsync(GPUMapMode.READ);
            const all = new Float32Array(rb.getMappedRange().slice(0));
            rb.unmap();
            freeReadbacks.push(rb);
            out.v = all.subarray(0, N);
            out.partAcc = all.subarray(N, N + EP);
            out.iters = new Float32Array(1);
            out.probe = probes.map((_, i) => all.subarray(N + EP + i * batchCap, N + EP + i * batchCap + n));
            out.ms = performance.now() - t0;
            return out;
        }
        function setInput(index, on) {
            if (on) inputWords[index >> 5] |= 1 << (index & 31); else inputWords[index >> 5] &= ~(1 << (index & 31));
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        function setAllInputs(fn) {
            inputWords.fill(0);
            for (let i = 0; i < f.inputs; i++) if (fn(i)) inputWords[i >> 5] |= 1 << (i & 31);
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        const buffers = [...bufs, tickBuf];
        const destroy = () => { buffers.forEach(b => b.destroy()); freeReadbacks.forEach(b => b.destroy()); };
        return { N, W, EP, NC: N + EP, ringLen, WG, batchCap, dt, leadY, vramBytes: buffers.reduce((s, b) => s + b.size, 0), solver: 'port',
            get tick() { return tick; }, runBatch, setInput, setAllInputs, voltage: (out, n) => out.v[n], destroy };
    }

    // IC の種類ごとの中身の関数（WGSL）。行の版（sim/tensor.js）が同じ式を使う。icDef、icState、P()、DT、NONE は使う側が用意する
    function icKindsWgsl(ext) {
        const src = onlyKinds(wgslIc(64, 1, 'lumped'), ext);
        return src.slice(src.indexOf('// ---- 種類ごとの中身'), src.indexOf('@compute')).replace(/T\.dt/g, 'DT');
    }
    global.SimEngine = { icKindsWgsl, TYPE, flatten, tile, buildClusters, buildLineAdj, initDevice, create, createLogic, createLocal,
        flattenWave, tileWave, createWave, createPort, wireY };
})(typeof window !== 'undefined' ? window : globalThis);

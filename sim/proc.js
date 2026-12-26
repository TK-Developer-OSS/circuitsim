// 手続き（バスサイクル）単位で進める版。SimEngine.createProc
//
// 考え方（CIRCUITSIM.md の「手続き単位で進める版」）:
//   - GPU の 1 スレッドは、1 命令 約 2 ns、VRAM の読み出し 約 25 ns、分岐 1 段 約 12 ns。8 MHz の 1 クロック（125 ns）の間にできることは少ない。
//     そこで、進める単位を「IC 1 個の出来事」から「CPU のバスサイクル 1 回（手続き）」まで大きくする
//   - CPU（今は Z80）は、バスサイクルごとに足の上げ下げの型（どの半周期でどの制御線が動くか）を持つ
//   - 周りの回路（ゲート、ROM、RAM、ラッチ）がその型にどう応えるかは、読み込み時に 3 値（0 / 1 / 不定）の出来事の追跡で求めて表にする。
//     表の引き数 = サイクルの種類 × 「応答を左右するビット」（ゲートや /CE に届くアドレスのビット、スイッチ、ラッチの出力）
//     表の中身 = CPU が取り込む値の出どころ、起きる書き込み（RAM、ラッチ）、取り込みの余裕、障害の印
//   - 実行時は GPU の 1 スレッド（= 基板 1 枚）が命令を順に実行し、バスサイクルごとに表を 1 回引く。時刻は半周期の数で数える
//   - 遅延はアナログの量から作る: 伝搬遅延 + 出力のなまりの半分 + 出力抵抗 × 配線の容量。取り込みの時刻に値が決まっていなければ障害で止める
//   - 配線の電圧は、切り替わった時刻と時定数から式で出す（画面の表示用。下の view）
//
// 使える回路: CPU（Z80 か 8088）が 1 個、発振器が CPU の CLK に直結、ほかは 表の IC・ROM・RAM・ラッチ・装置。ゲートだけで作ったラッチは未対応（例外を投げる）
//
// 8088（最小モード）の基板で足したもの（M.sym = true のときだけ働く。Z80 の基板の表は前と同じ）:
//   - アドレスラッチ（LE が CPU の ALE に直結した 74HC573）: 素通しとして扱い、出力は「CPU のアドレスのビット」そのものとみなす
//   - 双方向バッファ（74HC245）、512 KB の RAM、CF カード、電源投入のリセット（POR）、プルアップ付きの NMOS（反転として扱う）
//   - 値を式のまま運べる所を増やした: 1 入力のゲート（反転）は式を反転して通す（'!v6.9' のように頭に ! を付ける）。応答を左右するビット（表の引き数）が減る
//   - 浮いている線は 'f' と書いて、バッファを通っても「浮いている」と分かるようにする（取り込んだら障害）
//   - 押しボタンは、表の引き数にしないときは 'k0'（スイッチ 0 が押されている）という式で運ぶ
(function (global) {
    'use strict';
    const NONE = 0xffffffff, X = 2;
    const Z80 = global.SimZ80;      // 命令の定義（sim/z80.js。先に読み込んでおく）
    const I88 = global.SimI88;      // 8088 の命令の定義（sim/i8088.js）
    const DEV = global.SimDev;      // バスにつながる装置（FT245RL、SD カード。sim/dev.js。先に読み込んでおく）
    const v3 = (d) => (d === 'c0' ? 0 : d === 'c1' ? 1 : X);
    const not3 = (a) => (a === X ? X : 1 - a);
    const and3 = (a, b) => ((a === 0 || b === 0) ? 0 : (a === 1 && b === 1) ? 1 : X);
    // 値の反転（式のまま運ぶ値は、頭に ! を付ける）
    const neg = (d) => (d === 'c0' ? 'c1' : d === 'c1' ? 'c0' : (d === 'X' || d === 'C' || d === 'f') ? 'X' : d[0] === '!' ? d.slice(1) : '!' + d);
    const isSym = (d) => d !== 'c0' && d !== 'c1' && d !== 'X' && d !== 'C' && d !== 'f';

    // Z80 のバスサイクルの型。low = [出力のビット, 下げる半周期, 上げる前の最後の半周期]、den = データを出し始める半周期、sample = 取り込む半周期
    // （sim/engine.js の icZ80 と同じ上げ下げ）。出力のビット: 0〜15 アドレス、16〜23 データ、24 /M1、25 /MREQ、26 /IORQ、27 /RD、28 /WR、29 /RFSH
    const CYC_Z80 = [
        { name: 'M1（命令の読み出し）', len: 8, low: [[24, 0, 3], [25, 1, 3], [25, 5, 6], [27, 1, 3], [29, 4, 7]], den: -1, sample: 4 },
        { name: 'メモリ読み', len: 6, low: [[25, 1, 4], [27, 1, 4]], den: -1, sample: 5 },
        { name: 'メモリ書き', len: 6, low: [[25, 1, 4], [28, 3, 4]], den: 1, sample: -1 },
        { name: 'I/O 読み', len: 8, low: [[26, 2, 6], [27, 2, 6]], den: -1, sample: 7 },
        { name: 'I/O 書き', len: 8, low: [[26, 2, 6], [28, 2, 6]], den: 1, sample: -1 },
        { name: '割り込みの受け付け', len: 14, low: [[24, 0, 9], [26, 5, 9], [29, 10, 13], [25, 11, 12]], den: -1, sample: 10, intack: true },
    ];
    // 8088（最小モード）のバスサイクルの型。1 サイクル = 4 クロック = 半周期 8 個（sim/i8088.js の icI88 と同じ上げ下げ）。
    // 出力のビット: 0〜7 AD0〜AD7、8〜19 A8〜A19、20 ALE、21 /DEN、22 DT/R#、23 IO/M#、24 /RD、25 /WR、26 /INTA
    // high = 上げておく区間（ALE）、lvl = サイクルの間の値（DT/R#、IO/M#）、den = AD にデータを出し始める半周期（書き）、noAddr = AD にアドレスを出さない（割り込みの受け付け）
    const I88_IDLE = [0, 1, 1, 0, 1, 1, 1];      // 休みの間の制御線（ALE、/DEN、DT/R#、IO/M#、/RD、/WR、/INTA）
    const i88cyc = (name, io, wr, extra = {}) => ({ name, len: 8, high: [[20, 0, 0]], lvl: [[22, wr ? 1 : 0], [23, io ? 1 : 0]],
        low: wr ? [[25, 2, 5], [21, 1, 6]] : [[24, 2, 5], [21, 3, 5]], den: wr ? 2 : -1, sample: wr ? -1 : 6, ...extra });
    const CYC_I88 = [
        i88cyc('命令の読み出し', 0, 0), i88cyc('メモリ読み', 0, 0), i88cyc('メモリ書き', 0, 1), i88cyc('I/O 読み', 1, 0), i88cyc('I/O 書き', 1, 1),
        i88cyc('割り込みの受け付け', 0, 0, { low: [[26, 2, 5], [21, 3, 5]], noAddr: true, intack: true }),
    ];
    const FAULT = { 1: '取り込む値が決まっていない（遅延が間に合わない）', 2: 'バスで出力がぶつかっている', 4: 'RAM への書き込みが不確か', 8: 'ラッチや装置の取り込みが不確か', 16: '制御の入力が決まっていない',
        32: 'どの IC も出していない線（浮いている線）を取り込んだ', 64: 'セットアップ時間が足りない（データが決まるのが遅い）',
        128: '線の上で IC の出力どうしがぶつかっている（取り込まれてはいないので、止めずに注意として数える。8088 の基板だけ）' };
    const SETUP_NS = 30;        // Z80 がデータを取り込む縁の前に、データが決まっていなければならない時間
    // 入力の足の種類。'lut' と 'ctl' は、値が 0 / 1 に決まっていないと応答を追えない（表の引き数にする）。'data' は式のまま運ぶ。'level' は装置が実行時に見る
    const inClass = (kind, ib) => (kind === 0 || kind === 100 ? 'lut' : kind === 2 ? (ib < 15 ? 'addr' : 'ctl') : kind === 3 ? (ib < 15 ? 'addr' : ib < 18 ? 'ctl' : 'data')
        : kind === 1 ? (ib < 8 ? 'data' : 'ctl') : kind === 5 ? (ib === 0 ? 'clk' : ib >= 8 ? 'data' : 'ctl') : kind === 6 ? (ib < 8 ? 'data' : 'ctl') : kind === 7 ? 'level'
        : kind === 8 ? (ib < 16 ? 'data' : 'ctl') : kind === 9 ? (ib < 11 ? 'data' : ib === 15 ? 'level' : 'ctl') : kind === 11 ? (ib === 0 ? 'clk' : ib >= 8 ? 'data' : 'level')
        : kind === 12 ? (ib < 19 ? 'addr' : ib < 22 ? 'ctl' : 'data') : kind === 13 ? 'level' : 'none');

    // ---------------------------------------------------------------- 回路を読む
    function analyze(f, opt = {}) {
        const TYPE = global.SimEngine.TYPE;
        const NI = f.ic?.NI ?? 0;
        if (!NI) throw new Error('createProc: IC のない回路です');
        if (f.EL) throw new Error('createProc は配線素子のない回路（1 ネット 1 接点）だけに使えます');
        const def = f.ic.def, defF = new Float32Array(def.buffer, def.byteOffset, def.length);
        const floating = (n) => f.nodeC[n] > 0;
        const parent = Int32Array.from({ length: f.N }, (_, i) => i);
        const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
        for (let p = 0; p < f.EP; p++) if (f.partType[p] === TYPE.RESISTOR && floating(f.partA[p]) && floating(f.partB[p])) parent[find(f.partA[p])] = find(f.partB[p]);
        const nets = new Map();
        const net = (root) => { if (!nets.has(root)) nets.set(root, { root, drivers: [], cons: [], sws: [], pull: 1, pullR: Infinity }); return nets.get(root); };
        for (let p = 0; p < f.EP; p++) {
            const t = f.partType[p], A = f.partA[p], B = f.partB[p];
            if (t !== TYPE.RESISTOR && t !== TYPE.SWITCH) continue;
            if (floating(A) === floating(B)) continue;
            const n = net(find(floating(A) ? A : B)), val = f.nodeFixed[floating(A) ? B : A] > 2.5 ? 1 : 0;
            if (t === TYPE.SWITCH) n.sws.push({ idx: f.partG[p], val });
            else if (f.partP0[p] < n.pullR) { n.pullR = f.partP0[p]; n.pull = val; }
        }
        const ics = [];
        for (let i = 0; i < NI; i++) {
            const par = def[8 * i + 4], kind = def[par + 18];
            const mis = ((i * 5) % 7 - 3) * 0.015;      // createLogic と同じ（IC ごとのばらつき）
            const ic = { i, kind, par, X: def[par + 19], lut: def[8 * i + 2], mask: def[par + 20], ins: new Map(), outs: new Map(), variant: kind === 1 ? def[def[8 * i + 2]] : 0,
                tpd: defF[par] * (1 + mis) + defF[par + 1] * 0.5, rOut: 0.5 * (1 / defF[par + 4] + 1 / defF[par + 6]), half: defF[par + 21] };
            if (kind === 1 && ic.variant >= 3) throw new Error('createProc: フリップフロップとカウンター（74HC74、74LS161）のある回路は未対応です');
            for (let p = 0; p < def[8 * i + 1]; p++) {
                const o = def[8 * i] + 4 * p, node = def[o], role = def[o + 1], bit = def[o + 2];
                if (role === 0 || role === 4) {
                    const ib = role === 0 ? bit : bit >> 8;
                    if (node === NONE) ic.ins.set(ib, { c: 1 });
                    else if (!floating(node)) ic.ins.set(ib, { c: f.nodeFixed[node] > defF[par + 2] ? 1 : 0 });
                    else { const r = find(node); ic.ins.set(ib, { net: r, own: role === 4 ? bit & 0xff : -1 }); net(r).cons.push({ ic: i, ib }); }   // own = 同じ足が出力も兼ねるとき、その出力のビット（自分の出した値は読まない）
                }
                if ((role === 1 || role === 4) && node !== NONE && floating(node)) {
                    const ob = bit & 0xff, r = find(node);
                    // 出力がしきい値を横切るまでの時間に、出力抵抗 × 配線の容量（kΩ × pF = ns）の ln 2 倍を足す
                    ic.outs.set(ob, { net: r, node, rc: opt.rc === false ? 0 : Math.LN2 * ic.rOut * f.nodeC[node] });
                    net(r).drivers.push({ ic: i, ob });
                }
            }
            ics.push(ic);
        }
        const zs = ics.filter(ic => ic.kind === 5 || ic.kind === 11);
        if (zs.length !== 1) throw new Error(`createProc: CPU（Z80 / 8088）が ${zs.length} 個です（1 個の回路だけに使えます）`);
        const z = zs[0], clk = z.ins.get(0);
        const cpu = z.kind === 11 ? 'i88' : 'z80', sym = cpu === 'i88', AB = sym ? 20 : 16, DB = sym ? 32 : 16;      // AB = アドレスのビット数、DB = 'z' の書き方でデータが始まる番号
        if (!sym && f.partType.some(t => t === TYPE.NMOS)) throw new Error('createProc: トランジスタのある回路は未対応です');
        if (sym) {
            // プルアップの付いた NMOS（ソースが GND）は、反転（入力 1 個の表の IC と同じ扱い）として足す。番号は IC の続き
            for (let p = 0; p < f.EP; p++) {
                if (f.partType[p] !== TYPE.NMOS) continue;
                const d = f.partA[p], sN = f.partB[p], g = f.partG[p];
                if (!floating(d) || floating(sN) || f.nodeFixed[sN] > 0.5) continue;       // ドレインが固定、ソースが GND でないものは、応答に効かないので載せない
                const r = find(d), n = net(r);
                if (!(Number.isFinite(n.pullR) && n.pull === 1)) { if (n.cons.length) throw new Error('createProc: プルアップの無いオープンドレインの線があります（未対応）'); continue; }
                const i = ics.length, ic = { i, kind: 100, pseudo: true, par: -1, X: 0, lut: 0, mask: 0, ins: new Map(), outs: new Map(), variant: 0, tpd: 1, rOut: 0.005, half: 0 };
                if (!floating(g)) ic.ins.set(0, { c: f.nodeFixed[g] > 2.5 ? 1 : 0 });
                else { const rg = find(g); ic.ins.set(0, { net: rg, own: -1 }); net(rg).cons.push({ ic: i, ib: 0 }); }
                ic.outs.set(0, { net: r, node: d, rc: opt.rc === false ? 0 : Math.LN2 * n.pullR * f.nodeC[d] });
                n.drivers.push({ ic: i, ob: 0 });
                ics.push(ic);
            }
            // アドレスラッチ: 素通しのラッチ（74HC573）で、LE が CPU の ALE だけにつながっているもの。alias = 出力のビット → CPU のアドレスのビット
            for (const ic of ics) {
                if (ic.kind !== 1 || ic.variant !== 0) continue;
                const le = ic.ins.get(8), ln = le?.net !== undefined ? nets.get(le.net) : null;
                if (!ln || ln.drivers.length !== 1 || ln.drivers[0].ic !== z.i || ln.drivers[0].ob !== 20) continue;
                ic.alatch = true; ic.alias = new Map();
                for (const ob of ic.outs.keys()) { const sI = ic.ins.get(ob), d = sI?.net !== undefined ? nets.get(sI.net).drivers.find(x => x.ic === z.i && x.ob < AB) : null; if (d) ic.alias.set(ob, d.ob); }
            }
            // 表の IC: 出力ごとに、効く入力を調べておく（1 入力のゲートを「式のまま通す」ため）
            for (const ic of ics) {
                if (ic.kind !== 0) continue;
                const nin = Math.max(-1, ...ic.ins.keys()) + 1;
                ic.dep = new Map();
                if (nin > 16) continue;
                for (const ob of ic.outs.keys()) {
                    const dep = new Set();
                    for (let ib = 0; ib < nin; ib++) for (let a = 0; a < (1 << nin); a++) if (!((a >> ib) & 1) && ((def[ic.lut + a] ^ def[ic.lut + (a | 1 << ib)]) >> ob) & 1) { dep.add(ib); break; }
                    ic.dep.set(ob, dep);
                }
            }
        }
        const clkNet = clk?.net !== undefined ? nets.get(clk.net) : null;
        const osc = clkNet && clkNet.drivers.length === 1 ? ics[clkNet.drivers[0].ic] : null;
        if (!osc || osc.kind !== 4) throw new Error('createProc: CPU の CLK が発振器に直結していません');
        // クロックをほかへ配るのは、値をそのまま通すバッファ（バスへ出すだけ）なら構わない。そのほかは未対応
        if (clkNet.cons.some(c => c.ic !== z.i && !(sym && inClass(ics[c.ic].kind, c.ib) === 'data'))) throw new Error('createProc: クロックが CPU のほかにもつながっています（未対応）');
        const half = opt.halfNs ?? osc.half;
        // CPU のクロックのほかの発振器（1 kHz の割り込み源など）: 出力は、時刻で決まる表の引き数にする。P = 半周期（CPU のクロックの半周期の数）
        const periodic = ics.filter(ic => ic.kind === 4 && ic !== osc);
        for (const ic of periodic) { ic.P = Math.max(1, Math.round(ic.half / half)); }
        // 装置（FT245RL、SD カード、CF カード、電源投入のリセット）。リセットを先に並べる（ほかの装置が、その出力を見る）
        const devs = [...ics.filter(ic => ic.kind === 13), ...ics.filter(ic => ic.kind === 6 || ic.kind === 7 || ic.kind === 9)];
        // 応答を左右するビット（表の引き数）: ゲートや制御の入力に届く、Z80 のアドレス・スイッチ・ラッチの出力
        const keySrc = [];
        // 値が 0 / 1 に決まっていないと追えない線（need）。式のまま通せる IC（1 入力のゲート、反転に直した NMOS）の入力は、その出力の先が要るときだけ要る
        const need = new Set();
        const wants = (c) => {
            const ic = ics[c.ic], k = inClass(ic.kind, c.ib);
            if (k !== 'lut' && k !== 'ctl') return false;
            if (!sym || (ic.kind !== 0 && ic.kind !== 100)) return true;
            if (ic.kind === 100) return need.has(ic.outs.get(0).net);
            if (!ic.dep.size && ic.outs.size) return true;
            for (const [ob, o] of ic.outs) {
                const dep = ic.dep.get(ob);
                if (!dep || !dep.has(c.ib)) continue;
                if ([...dep].filter(ib => ic.ins.get(ib)?.net !== undefined).length > 1) return true;      // 2 入力以上のゲート: 値が要る
                if (need.has(o.net)) return true;
            }
            return false;
        };
        for (let again = true; again;) {
            again = false;
            for (const n of nets.values()) if (n !== clkNet && !need.has(n.root) && n.cons.some(wants)) { need.add(n.root); again = true; }
        }
        for (const n of nets.values()) {
            if (n === clkNet) continue;
            const concrete = need.has(n.root);
            if (n.cons.length && (!sym || concrete)) for (const s of n.sws) if (!keySrc.some(k => k.t === 's' && k.idx === s.idx)) keySrc.push({ t: 's', idx: s.idx });
            if (!concrete) continue;
            for (const d of n.drivers) {
                const k = ics[d.ic].kind, pushA = (b) => { if (!keySrc.some(x => x.t === 'a' && x.b === b)) keySrc.push({ t: 'a', b }); };
                if (d.ic === z.i && d.ob < AB) pushA(d.ob);
                else if (k === 5 && d.ob < 24) throw new Error('createProc: Z80 のデータの足がゲートや制御の入力につながっています（未対応）');
                else if (k === 1 && ics[d.ic].alatch) { if (ics[d.ic].alias.has(d.ob)) pushA(ics[d.ic].alias.get(d.ob)); }
                else if (k === 1 && ics[d.ic].variant !== 2) keySrc.push({ t: 'q', ic: d.ic, ob: d.ob });
                else if (k === 1 && !sym) throw new Error('createProc: バッファの出力がゲートや制御の入力につながっています（未対応）');
                else if (k === 2 || k === 3 || k === 12) throw new Error('createProc: メモリのデータの足がゲートや制御の入力につながっています（未対応）');
                else if (k === 8 || k === 9) throw new Error('createProc: バスバッファや CF カードのデータの足がゲートや制御の入力につながっています（未対応）');
                else if (k === 4) keySrc.push({ t: 'o', ic: d.ic, ob: 0 });
                else if (k === 6 && d.ob < 8) throw new Error('createProc: FIFO のデータの足がゲートや制御の入力につながっています（未対応）');
                else if (k === 13) throw new Error('createProc: リセットの部品の出力が、アドレスのデコードなどのゲートにつながっています（未対応）');
                else if (k === 6 || k === 7) keySrc.push({ t: 'v', ic: d.ic, ob: d.ob });
            }
        }
        keySrc.sort((a, b) => 'asqvo'.indexOf(a.t) - 'asqvo'.indexOf(b.t) || (a.b ?? a.idx ?? a.ic * 32 + a.ob) - (b.b ?? b.idx ?? b.ic * 32 + b.ob));
        if (keySrc.length > 12) throw new Error(`createProc: 応答を左右するビットが ${keySrc.length} 個あります（12 個まで）`);
        return { f, def, defF, ics, nets, z, osc, clkNet, half, keySrc, K: keySrc.length, find, floating, setupNs: opt.setupNs ?? SETUP_NS, periodic, devs,
            cpu, sym, AB, DB, CYC: sym ? CYC_I88 : CYC_Z80 };
    }

    // ---------------------------------------------------------------- バスサイクル 1 回を 3 値で追う
    // 値の書き方（文字列）: 'c0' 'c1' = 0 / 1、'X' = 不定、'C' = ぶつかり、'z16' = Z80 の出力ビット 16（その時の値）、'm4.3' = IC 4（メモリ）のデータのビット 3、'q2.5' = IC 2（ラッチ）の Q5
    // free = 値を決めずに追う引き数のビット（アドレスなら 'z5' のように式のまま流す）。それでも結果が決まれば、そのビットがどちらでも同じ結果になる（build が、表を作る手間を減らすのに使う）
    function simulate(M, ty, key, free = 0) {
        const cy = M.CYC[ty], half = M.half, { ics, nets, z } = M;
        const keyOf = (pred) => { const j = M.keySrc.findIndex(pred); return j < 0 || ((free >> j) & 1) ? -1 : (key >> j) & 1; };
        const swOn = (idx) => keyOf(k => k.t === 's' && k.idx === idx) === 1;
        const out = ics.map(() => []);
        const addrD = (b) => { const v = keyOf(k => k.t === 'a' && k.b === b); return v < 0 ? 'z' + b : 'c' + v; };
        const qD = (i, ob) => { const v = keyOf(k => k.t === 'q' && k.ic === i && k.ob === ob); return v < 0 ? `q${i}.${ob}` : 'c' + v; };
        const vD = (i, ob) => { const v = keyOf(k => k.t === 'v' && k.ic === i && k.ob === ob); return v < 0 ? `v${i}.${ob}` : 'c' + v; };       // 装置の出力
        const oD = (i) => { const v = keyOf(k => k.t === 'o' && k.ic === i); return v < 0 ? `o${i}.0` : 'c' + v; };                               // 発振器（CPU のクロック以外）の出力
        const prevCtl = new Map();      // 縁を見る足の、前の値（74HC574 の CLK、FIFO の RD# と WR）
        // pass = true: 値をそのまま通す IC（バスバッファ）が読むとき。どの IC も出しておらず、プルアップも無い線は 'f'（浮いている）と返す
        const resolve = (root, self, own = -1, pass = false) => {
            const n = nets.get(root);
            let symSw = null;       // 表の引き数になっていないスイッチ（式のまま運ぶ）
            for (const s of n.sws) { if (swOn(s.idx)) return 'c' + s.val; if (M.sym && !M.keySrc.some(k => k.t === 's' && k.idx === s.idx)) symSw = s; }
            let found = null, cnt = 0, unk = false;
            for (const d of n.drivers) {
                if (d.ic === self && d.ob === own) continue;
                const o = out[d.ic][d.ob];
                if (!o) continue;
                if (o.en === 1) { cnt++; found = o.d; } else if (o.en === X) unk = true;
            }
            if (cnt > 1) return 'C';
            if (unk) return 'X';
            if (cnt === 1) return found;
            if (symSw && symSw.val !== n.pull) return (symSw.val === 1 ? '' : '!') + 'k' + symSw.idx;
            if (pass && M.sym && !Number.isFinite(n.pullR)) return 'f';
            return 'c' + n.pull;
        };
        // 配線を今決めているもの（画面の電圧用）: 's3' = スイッチ 3、'd4.2' = IC 4 の出力ビット 2、'p' = プルアップ / プルダウン、'f' = 浮いている、'C' = ぶつかり、'X' = 不定
        const resolveHow = (root) => {
            const n = nets.get(root);
            for (const s of n.sws) if (swOn(s.idx)) return 's' + s.idx;
            let found = null, cnt = 0, unk = false;
            for (const d of n.drivers) { const o = out[d.ic][d.ob]; if (!o) continue; if (o.en === 1) { cnt++; found = d; } else if (o.en === X) unk = true; }
            if (cnt > 1) return 'C';
            if (unk) return 'X';
            return cnt === 1 ? `d${found.ic}.${found.ob}` : Number.isFinite(n.pullR) ? 'p' : 'f';
        };
        const inD = (ic, ib) => { const s = ic.ins.get(ib); return !s ? 'c1' : s.net === undefined ? 'c' + s.c : resolve(s.net, ic.i, s.own); };
        const passD = (ic, ib) => { const s = ic.ins.get(ib); return !s ? 'c1' : s.net === undefined ? 'c' + s.c : resolve(s.net, ic.i, s.own, true); };
        const hold = new Map();         // アドレスラッチが覚えている値（出力のビットごとの書き方）
        const rec = { ramW: new Map(), latch: new Map(), dev: [] };
        // IC の出力を、今の入力から決める。返り値 = [出力のビット, { en, d }] の並び
        const evalIc = (ic, t) => {
            const res = [];
            if (ic.kind === 0) {
                let base = 0; const unk = [], symIn = new Map();
                for (const ib of ic.ins.keys()) { const d = inD(ic, ib), v = v3(d); if (v === 1) base |= 1 << ib; else if (v === X) { unk.push(ib); if (M.sym && isSym(d)) symIn.set(ib, d); } }
                let ones = 0, zeros = 0;
                if (unk.length > 10) { ones = zeros = 0xffffffff; }
                else for (let m = 0; m < (1 << unk.length); m++) {
                    let a = base; unk.forEach((ib, j) => { if ((m >> j) & 1) a |= 1 << ib; });
                    const o = M.def[ic.lut + a]; ones |= o; zeros |= ~o;
                }
                for (const ob of ic.outs.keys()) {
                    let d = ((ones >> ob) & 1) && ((zeros >> ob) & 1) ? 'X' : 'c' + ((ones >> ob) & 1);
                    if (d === 'X' && symIn.size) {
                        // 決まっていない入力のうち、この出力に効くのが「式のまま運んでいる値」1 つだけなら、その式（か、その反転）を出す
                        const deps = unk.filter(ib => ic.dep?.get(ob)?.has(ib));
                        if (deps.length === 1 && symIn.has(deps[0])) d = ((M.def[ic.lut + (base | 1 << deps[0])] >> ob) & 1) ? symIn.get(deps[0]) : neg(symIn.get(deps[0]));
                    }
                    res.push([ob, { en: 1, d }]);
                }
            } else if (ic.kind === 100) {
                res.push([0, { en: 1, d: neg(inD(ic, 0)) }]);       // プルアップ付きの NMOS = 反転
            } else if (ic.kind === 13) {
                for (const ob of ic.outs.keys()) res.push([ob, { en: 1, d: vD(ic.i, ob) }]);       // 電源投入のリセット: 出力は実行時に決まる
            } else if (ic.kind === 8) {
                // 双方向バッファ（74HC245）: DIR が High なら A → B、Low なら B → A。/OE が High なら両方とも出さない
                const oe = not3(v3(inD(ic, 17))), dir = v3(inD(ic, 16));
                for (const ob of ic.outs.keys()) res.push([ob, ob < 8 ? { en: and3(oe, not3(dir)), d: passD(ic, 8 + ob) } : { en: and3(oe, dir), d: passD(ic, ob - 8) }]);
            } else if (ic.kind === 9) {
                // CF カード（True IDE）: /CS0 と /DIOR が Low の間、レジスタの値を出す。読み終わり（/DIOR の立ち上がり）と書き終わり（/DIOW の立ち上がり）を出来事として残す。
                // /CS1（代替ステータス）は見ていない。/RESET は実行時に見る
                const cs0 = not3(v3(inD(ic, 11))), ior = not3(v3(inD(ic, 13))), iow = not3(v3(inD(ic, 14))), pv = prevCtl.get(ic.i);
                for (const ob of ic.outs.keys()) res.push([ob, { en: and3(ior, cs0), d: `v${ic.i}.${ob}` }]);
                if (pv && cs0 !== 0) {
                    const da = () => [8, 9, 10].map(ib => inD(ic, ib));
                    for (const [ev, was, now, pat] of [['cfrd', pv.ior, ior, da], ['cfwr', pv.iow, iow, () => [...Array.from({ length: 8 }, (_, k) => inD(ic, k)), ...da()]]]) {
                        if (was === now) continue;
                        if (was === 1 && now === 0 && cs0 === 1) rec.dev.push({ ic: ic.i, ev, t, bad: false, pat: pat() });
                        else if (was === X || now === X || cs0 === X) rec.dev.push({ ic: ic.i, ev, t, bad: true, pat: [] });
                    }
                }
                prevCtl.set(ic.i, { ior, iow });
            } else if (ic.kind === 2 || ic.kind === 3 || ic.kind === 12) {
                // メモリ。足の並び: ROM / RAM（62256）は 0〜14 アドレス、15 /CE、16 /OE、17 /WE、18〜 データ。512 KB の RAM は 0〜18 アドレス、19 /CE、20 /OE、21 /WE、22〜 データ
                const nA = ic.kind === 12 ? 19 : 15;
                const ce = not3(v3(inD(ic, nA))), oe = not3(v3(inD(ic, nA + 1))), we = ic.kind !== 2 ? not3(v3(inD(ic, nA + 2))) : 0;
                let addrOk = true;
                for (let ib = 0; ib < nA; ib++) { const d = inD(ic, ib); if (d === 'X' || d === 'C') addrOk = false; }
                const en = and3(and3(ce, oe), not3(we));
                for (const ob of ic.outs.keys()) res.push([ob, { en, d: addrOk ? `m${ic.i}.${ob}` : 'X' }]);
                const wa = and3(ce, we);
                if (wa !== 0) { if (!rec.ramW.has(ic.i)) rec.ramW.set(ic.i, []); rec.ramW.get(ic.i).push({ t, wa, addrOk, pat: Array.from({ length: 8 }, (_, k) => inD(ic, nA + 3 + k)) }); }
            } else if (ic.kind === 1 && ic.variant === 2) {
                // 3 状態バッファ（74HC541）: 入力の値をそのまま出す
                const en = and3(not3(v3(inD(ic, 9))), not3(v3(inD(ic, 10))));
                for (const ob of ic.outs.keys()) res.push([ob, { en, d: passD(ic, ob) }]);
            } else if (ic.kind === 1 && ic.alatch) {
                // アドレスラッチ: ALE が High の間は入力をそのまま出し、下がったら、そのときの値を持ち続ける（値の書き方ごと覚える）
                const le = v3(inD(ic, 8)), en = not3(v3(inD(ic, 9)));
                if (!hold.has(ic.i)) hold.set(ic.i, new Map());
                const h = hold.get(ic.i);
                for (const ob of ic.outs.keys()) {
                    if (le === 1) h.set(ob, inD(ic, ob)); else if (le === X) h.set(ob, 'X');
                    res.push([ob, { en, d: h.get(ob) ?? 'X' }]);
                }
            } else if (ic.kind === 1) {
                const le = v3(inD(ic, 8)), en = not3(v3(inD(ic, 9)));
                for (const ob of ic.outs.keys()) res.push([ob, { en, d: qD(ic.i, ob) }]);
                const push = (l) => { if (!rec.latch.has(ic.i)) rec.latch.set(ic.i, []); rec.latch.get(ic.i).push({ t, le: l, pat: Array.from({ length: 8 }, (_, k) => inD(ic, k)) }); };
                if (ic.variant === 1) {
                    // 縁で取り込む（74HC574）: CLK が 0 → 1 になった時の D
                    const pv = prevCtl.get(ic.i);
                    if (pv === 0 && le === 1) push(1); else if (pv !== undefined && pv !== le && (pv === X || le === X)) push(X);
                    prevCtl.set(ic.i, le);
                } else if (le !== 0) push(le);
            } else if (ic.kind === 6) {
                // FIFO（FT245RL）: RD# が Low の間、受信の先頭を出す。RD# が上がると次へ。WR の立ち下がりで D を送信へ積む
                const rd = not3(v3(inD(ic, 8))), wr = v3(inD(ic, 9)), pv = prevCtl.get(ic.i);
                for (const ob of ic.outs.keys()) res.push([ob, ob < 8 ? { en: rd, d: `v${ic.i}.${ob}` } : { en: 1, d: vD(ic.i, ob) }]);
                if (pv) {
                    if (pv.rd === 1 && rd === 0) rec.dev.push({ ic: ic.i, ev: 'rd', t, bad: false, pat: [] });
                    else if (pv.rd !== rd && (pv.rd === X || rd === X)) rec.dev.push({ ic: ic.i, ev: 'rd', t, bad: true, pat: [] });
                    if (pv.wr !== wr && (pv.wr === 1 && wr === 0 || pv.wr === X || wr === X)) rec.dev.push({ ic: ic.i, ev: 'wr', t, bad: !(pv.wr === 1 && wr === 0), pat: Array.from({ length: 8 }, (_, k) => inD(ic, k)) });
                }
                prevCtl.set(ic.i, { rd, wr });
            } else if (ic.kind === 7) {
                for (const ob of ic.outs.keys()) res.push([ob, { en: 1, d: vD(ic.i, ob) }]);
            }
            return res;
        };
        // 始めの状態: 制御線はすべて High、アドレスは不定（前のサイクルの値）、データは出していない
        if (M.cpu === 'i88') for (const ob of z.outs.keys()) out[z.i][ob] = ob < 8 ? { en: 0, d: 'X' } : ob < 20 ? { en: 1, d: 'X' } : { en: 1, d: 'c' + I88_IDLE[ob - 20] };
        else for (const ob of z.outs.keys()) out[z.i][ob] = ob < 16 ? { en: 1, d: 'X' } : ob < 24 ? { en: 0, d: 'z' + ob } : { en: 1, d: 'c1' };
        for (const ob of M.osc.outs.keys()) out[M.osc.i][ob] = { en: 1, d: 'X' };
        for (const ic of M.periodic) for (const ob of ic.outs.keys()) out[ic.i][ob] = { en: 1, d: oD(ic.i) };
        const passive = ics.filter(ic => ic !== z && ic.kind !== 4);
        const same = (a, b) => a && b && a.en === b.en && a.d === b.d;
        for (let it = 0; ; it++) {
            let changed = false;
            for (const ic of passive) for (const [ob, s] of evalIc(ic, -Infinity)) if (!same(out[ic.i][ob], s)) { out[ic.i][ob] = s; changed = true; }
            if (!changed) break;
            if (it > 60) throw new Error('createProc: ゲートが輪になっていて落ち着きません（未対応）');
        }
        rec.ramW.clear(); rec.latch.clear(); rec.dev.length = 0;
        // 実行時に見る足（'level'）に届いている値の書き方。バスサイクルによらない（休みの状態で決まる）ものだけが使える
        const lvD = new Map();
        for (const ic of ics) for (const ib of ic.ins.keys()) if (inClass(ic.kind, ib) === 'level') lvD.set(`${ic.i}.${ib}`, inD(ic, ib));
        const waves = new Map();
        // 線の時刻表: [時刻, 値, 決めているもの, ぶつかっているときは出している IC の出力の一覧 / 決まっていないときは、ぶつかり得るか]
        const fighters = (root) => nets.get(root).drivers.filter(d => out[d.ic][d.ob]?.en === 1).map(d => `${d.ic}.${d.ob}`);
        // 出すかどうかが決まっていない出力があって、ほかの出力とぶつかり得るか（出している + 決まっていない が 2 つ以上）
        const mayFight = (root) => { let n1 = 0, nx = 0; for (const d of nets.get(root).drivers) { const e = out[d.ic][d.ob]?.en; if (e === 1) n1++; else if (e === X) nx++; } return nx > 0 && n1 + nx > 1; };
        const wx = (root, how) => (how === 'C' ? fighters(root) : how === 'X' ? mayFight(root) : undefined);
        for (const n of nets.values()) { const how = resolveHow(n.root); waves.set(n.root, [[-Infinity, resolve(n.root, -1), how, wx(n.root, how)]]); }
        const sched = ics.map((ic, i) => out[i].map(s => s));
        const queue = [];
        const zt = (h, ob) => h * half + z.tpd + (z.outs.get(ob)?.rc ?? 0);
        const zev = (h, ob, s) => { if (z.outs.has(ob)) queue.push({ t: zt(h, ob), ic: z.i, ob, s }); };
        if (M.cpu === 'i88') {
            // 8088: AD0〜AD7 は、始めの 2 つの半周期がアドレス、そのあと書きならデータ、読みなら離す。A8〜A19 はサイクルの間ずっとアドレス
            for (let b = 0; b < 20; b++) {
                if (!(cy.noAddr && b < 8)) zev(0, b, { en: 1, d: addrD(b) });
                if (b >= 8) zev(cy.len, b, { en: 1, d: 'X' });
                else if (cy.den >= 0) { zev(cy.den, b, { en: 1, d: 'z' + (M.DB + b) }); zev(cy.len, b, { en: 0, d: 'X' }); }
                else if (!cy.noAddr) zev(2, b, { en: 0, d: 'X' });
            }
            for (const [bit, a, b] of cy.high) { zev(a, bit, { en: 1, d: 'c1' }); zev(b + 1, bit, { en: 1, d: 'c0' }); }
            for (const [bit, v] of cy.lvl) { zev(0, bit, { en: 1, d: 'c' + v }); zev(cy.len, bit, { en: 1, d: 'c' + I88_IDLE[bit - 20] }); }
        } else {
            for (let b = 0; b < 16; b++) { zev(0, b, { en: 1, d: addrD(b) }); zev(cy.len, b, { en: 1, d: 'X' }); }
            if (cy.den >= 0) for (let b = 16; b < 24; b++) { zev(cy.den, b, { en: 1, d: 'z' + b }); zev(cy.len, b, { en: 0, d: 'z' + b }); }
        }
        for (const [bit, a, b] of cy.low) { zev(a, bit, { en: 1, d: 'c0' }); zev(b + 1, bit, { en: 1, d: 'c1' }); }
        // CPU の制御の入力。Z80 は表に入れる（/RESET、/INT）。8088 は実行時に式で見る（lvD）ので、ここでは見ない
        const ctlIn = () => { let v = 0, bad = false; if (M.cpu === 'i88') return { v, bad }; for (const ib of z.ins.keys()) if (ib >= 1 && ib < 8) { const d = v3(inD(z, ib)); if (d === X) bad = true; else v |= d << ib; } return { v, bad }; };
        const res = { ty, key, ctl: ctlIn(), sample: null, flags: 0, lvD };
        if (res.ctl.bad) res.flags |= 16;
        if (cy.sample >= 0) queue.push({ t: cy.sample * half, sample: true });
        let last = 0;
        while (queue.length) {
            let t = Infinity; for (const e of queue) if (e.t < t) t = e.t;
            const now = [], rest = [];
            for (const e of queue) (e.t <= t + 1e-9 ? now : rest).push(e);
            queue.length = 0; queue.push(...rest);
            const touched = new Set();
            for (const e of now) if (!e.sample) { out[e.ic][e.ob] = e.s; touched.add(ics[e.ic].outs.get(e.ob).net); last = t; }
            const todo = new Set();
            for (const r of touched) {
                const w = waves.get(r), d = resolve(r, -1), how = resolveHow(r), l = w[w.length - 1];
                if (l[1] !== d || l[2] !== how) w.push([t, d, how, wx(r, how)]);
                for (const c of nets.get(r).cons) if (c.ic !== z.i && ics[c.ic].kind !== 4) todo.add(c.ic);
            }
            for (const i of todo) for (const [ob, s] of evalIc(ics[i], t)) if (!same(sched[i][ob], s)) { sched[i][ob] = s; queue.push({ t: t + ics[i].tpd + ics[i].outs.get(ob).rc, ic: i, ob, s }); }
            if (now.some(e => e.sample)) {
                const pat = Array.from({ length: 8 }, (_, k) => inD(z, 8 + k));
                let since = -Infinity;
                for (let k = 0; k < 8; k++) { const s = z.ins.get(8 + k); if (s?.net !== undefined) { const w = waves.get(s.net); since = Math.max(since, w[w.length - 1][0]); } }
                res.sample = { pat, slack: t - since, t };
                const hows = []; for (let k = 0; k < 8; k++) { const s = z.ins.get(8 + k); if (s?.net !== undefined) hows.push(resolveHow(s.net)); }
                if (pat.includes('X')) res.flags |= 1;
                if (pat.includes('C')) res.flags |= 2;
                if (hows.includes('f') || pat.includes('f')) res.flags |= 32;
                if (!(res.flags & 35) && t - since < (M.setupNs ?? SETUP_NS)) res.flags |= 64;
            }
        }
        res.acts = [];
        for (const [i, list] of rec.ramW) {
            const fin = list[list.length - 1], bad = list.some(r => r.wa === X || !r.addrOk) || fin.pat.some(d => d === 'X' || d === 'C');
            if (bad) res.flags |= 4;
            res.acts.push({ kind: 'ram', ic: i, pat: fin.pat, t0: list[0].t, t1: fin.t });
        }
        for (const [i, list] of rec.latch) {
            const fin = list[list.length - 1], bad = list.some(r => r.le === X) || fin.pat.some(d => d === 'X' || d === 'C');
            if (bad) res.flags |= 8;
            res.acts.push({ kind: 'latch', ic: i, pat: fin.pat, t0: list[0].t, t1: fin.t, tOut: Math.max(0, list[0].t) + ics[i].tpd });
        }
        for (const e of rec.dev) {
            if (e.bad || e.pat.some(d => d === 'X' || d === 'C')) res.flags |= 8;
            res.acts.push({ kind: 'dev', ic: e.ic, ev: e.ev, pat: e.pat, t0: e.t, t1: e.t });
        }
        if (M.sym) {
            // 出力どうしのぶつかり（誰も取り込まなくても、実物では電流が流れる）: サイクルの中で半周期の半分より長く続いたら、注意の印（128）を付ける。短い重なり（バスの向きが変わる瞬間）は数えない。
            // unk = 出すか出さないかが決まっていない出力があって、ほかの出力とぶつかり得る線がある（引き数を決めずに追ったとき。ぶつかりを見落とさないよう、build はその引き数を分ける）
            const end = cy.len * half;
            for (const [root, w] of waves) for (let k = 0; k < w.length; k++) {
                const from = Math.max(w[k][0], 0), to = Math.min(w[k + 1]?.[0] ?? end, end);
                if (to <= from) continue;
                if (w[k][2] === 'X' && w[k][3] === true) res.unk = true;
                if (w[k][2] === 'C' && to - from > half / 2) { res.flags |= 128; (res.fights ??= []).push({ net: root, from, to, who: w[k][3] }); }
            }
        }
        res.waves = waves; res.tail = last - cy.len * half;
        return res;
    }

    // ---------------------------------------------------------------- 値の書き方 → WGSL の式
    // descs[k] = ビット k に入る値。addr / dout / m<ic> / q<ic> という変数から組み立てる
    // DB = 'z' の書き方でデータが始まる番号（Z80 は 16、8088 は 32）。頭の '!' は反転、'k3' = スイッチ 3 が押されている、'f' = 浮いている線（1 と読む）
    function patExpr(descs, DB = 16) {
        let c = 0; const items = [];
        descs.forEach((d0, k) => {
            const inv = d0[0] === '!', d = inv ? d0.slice(1) : d0, n0 = items.length;
            if (d === 'c1' || d === 'f') c |= 1 << k;
            else if (d[0] === 'z') { const b = +d.slice(1); items.push(b >= DB ? { src: 'dout', sb: b - DB, k } : { src: 'addr', sb: b, k }); }
            else if (d[0] === 'm' || d[0] === 'q') { const [i, ob] = d.slice(1).split('.'); items.push({ src: d[0] + i, sb: +ob, k }); }
            else if (d[0] === 'v' || d[0] === 'o') { const [i, ob] = d.slice(1).split('.'); items.push({ src: (d[0] === 'v' ? 'dv' : 'ov') + i, sb: +ob, k }); }
            else if (d[0] === 'k') items.push({ src: 'sw', sb: +d.slice(1), k });
            if (items.length > n0) items[n0].inv = inv;
        });
        items.sort((a, b) => (a.src < b.src ? -1 : a.src > b.src ? 1 : a.k - b.k));
        const runs = [];
        for (const it of items) {
            const r = runs[runs.length - 1];
            if (r && r.src === it.src && r.inv === it.inv && r.k + r.len === it.k && r.sb + r.len === it.sb) r.len++; else runs.push({ ...it, len: 1 });
        }
        const terms = runs.map(r => {
            const src = r.inv ? `(~${r.src})` : r.src;
            let e = r.sb ? `(${src} >> ${r.sb}u)` : src;
            e = `(${e} & ${((2 ** r.len) - 1) >>> 0}u)`;
            return r.k ? `(${e} << ${r.k}u)` : e;
        });
        if (c || !terms.length) terms.push(`${c >>> 0}u`);
        return { expr: terms.join(' | '), mems: [...new Set(runs.filter(r => r.src[0] === 'm').map(r => +r.src.slice(1)))], devs: [...new Set(runs.filter(r => r.src.startsWith('dv')).map(r => +r.src.slice(2)))] };
    }

    function build(f, opt = {}) {
        const M = analyze(f, opt), { ics, nets, z, K } = M;
        const CYC = M.CYC, i88 = M.cpu === 'i88', DB = M.DB;
        const pexpr = (descs) => patExpr(descs, DB);
        const nAddr = (ic) => (ic.kind === 12 ? 19 : 15);
        // メモリの番地の式（アドレスの足が何につながっているか）。from〜to = 入力の番号（CF カードのレジスタの番号の足にも使う）
        const addrDescs = (ic, from = 0, to = nAddr(ic)) => {
            const descs = [];
            for (let ib = from; ib < to; ib++) {
                const s = ic.ins.get(ib);
                if (!s) { descs.push('c1'); continue; }
                if (s.net === undefined) { descs.push('c' + s.c); continue; }
                const n = nets.get(s.net), ds = n.drivers.filter(d => d.ic !== ic.i || d.ob !== s.own);
                if (!ds.length) descs.push('c' + n.pull);
                else if (ds.length === 1 && ds[0].ic === z.i && ds[0].ob < M.AB) descs.push('z' + ds[0].ob);
                else if (ds.length === 1 && ics[ds[0].ic].alatch && ics[ds[0].ic].alias.has(ds[0].ob)) descs.push('z' + ics[ds[0].ic].alias.get(ds[0].ob));       // アドレスラッチの先 = CPU のアドレスそのもの
                else if (ds.length === 1 && ics[ds[0].ic].kind === 1 && !ics[ds[0].ic].alatch) descs.push(`q${ds[0].ic}.${ds[0].ob}`);
                else throw new Error('createProc: メモリのアドレスの足が、CPU のアドレスにもラッチにも直結していません（未対応）');
            }
            return descs;
        };
        const memMask = (ic) => (ic.kind === 12 ? 0x7ffff : (0x7fff & ic.mask) >>> 0);
        const memAddr = (ic) => `(${pexpr(addrDescs(ic)).expr}) & ${memMask(ic)}u`;
        // アドレスの足が Z80 の A0〜 にそのままつながっている（番地 = アドレス & マスク）なら、近道が使える
        const plainAddr = (ic) => addrDescs(ic).every((d, k) => !((memMask(ic) >> k) & 1) || d === 'z' + k);
        // ROM は、応答の表の後ろに「その番地のバイト | 次のバイト << 8 | その次 << 16 | 命令の種類 << 24」の語で並べておく（romBase = その位置）。
        // 命令の読み出しで 1 語読めば、命令コードと種類と、続く 2 バイトがそろう（GPU では、前の読み出しの結果で番地が決まる読み出しが 1 回 100 ns 以上かかる。その回数を減らす）
        const romBase = new Map();
        // 表の並び: [0, NE) 応答の語、[NE, 2NE) 近道で読み書きするメモリの位置、[2NE, 3NE) そのマスク、CT から 1024 語 = 命令の表（4 ページ。中身は種類の順位）、そのあと ROM
        // 命令の表: Z80 は 4 ページ（中身は種類の順位）、8088 は 2 ページ（中身は種類の番号そのまま）
        const NE = CYC.length << K, CT = 3 * NE, rank = i88 ? null : Z80.procRank(['INT']), NT = i88 ? 512 : 1024;
        const clsOf = (k) => (i88 ? M.def[z.lut + k] : rank[M.def[z.lut + k]]);
        let tabLen = CT + NT;
        for (const ic of ics) if (ic.kind === 2) { romBase.set(ic.i, tabLen); tabLen += ic.mask + 1 + 4; }
        // wide = true: データバスにそのまま載る読み方（romRd で読む）。false: 1 バイトだけ（ビットを入れ替えてつないである回路など）
        const memRead = (i, wide = false) => { const ic = ics[i]; return ic.kind === 2 ? (wide ? `romRd(${romBase.get(i)}u + (${memAddr(ic)}))` : `icDef[${ic.lut}u + (${memAddr(ic)})]`) : `icState[base + ${ic.X}u + (${memAddr(ic)})]`; };
        const resp = [], samps = ['["c1","c1","c1","c1","c1","c1","c1","c1"]'], acts = ['[]'];
        const tab = new Uint32Array(tabLen);
        for (let k = 0; k < NT; k++) tab[CT + k] = clsOf(k);
        for (const [i, at] of romBase) {
            const ic = ics[i], n = ic.mask + 1, b = (a) => M.def[ic.lut + (a & ic.mask)] & 0xff;
            for (let a = 0; a < n; a++) tab[at + a] = (b(a) | b(a + 1) << 8 | b(a + 2) << 16 | clsOf(b(a)) << 24) >>> 0;
            for (let a = 0; a < 4; a++) tab[at + n + a] = 0xffffffff;
        }
        const icNm = (i) => opt.icNames?.[i] ?? `IC${i}`;
        const report = { halfNs: M.half, keys: M.keySrc.map(k => (k.t === 'a' ? `A${k.b}` : k.t === 's' ? `スイッチ ${k.idx}` : k.t === 'q' ? `ラッチ ${icNm(k.ic)} の Q${k.ob}` : k.t === 'o' ? `${icNm(k.ic)} の出力（時刻で決まる）` : `${icNm(k.ic)} の出力 ${k.ob}`)), cycles: [], warnings: [] };
        let maxTail = 0;
        // 表の 1 語: 0〜7 取り込む値の出どころ、8〜15 起きる書き込み、16〜23 障害の印、24 = /RESET が Low、25 = /INT が Low。ふつうは 8〜23 が 0（速い道を通る）
        // 近道（bit 26〜28）: 1 = ROM をそのまま読む、2 = RAM をそのまま読む、3 = RAM へそのまま書く。障害もほかの動作も無く、データバスにそのまま載り、番地 = アドレス & マスク のとき
        const entry = (ty, r) => {
            let sp = 0;
            if (r.sample) { const j = JSON.stringify(r.sample.pat); sp = samps.indexOf(j); if (sp < 0) { sp = samps.length; samps.push(j); } }
            const ja = JSON.stringify(r.acts.map(a => ({ kind: a.kind, ic: a.ic, ev: a.ev, pat: a.pat })));
            let ac = acts.indexOf(ja); if (ac < 0) { ac = acts.length; acts.push(ja); }
            if (sp > 255 || ac > 255) throw new Error('createProc: 応答の種類が多すぎます');
            // Z80 の割り込みの受け付けでは、バスに何も載っていなくてよい（IM 1 は読んだ値を使わない）。浮いた線とセットアップ不足は障害にしない
            // 8088 は 2 回目のサイクルで割り込みの番号を読むので、障害の印は残す（1 回目は読んだ値を使わないので、WGSL の i8bus7 が印を落とす）
            if (CYC[ty].intack && !M.sym) r.flags &= ~(1 | 32 | 64);
            if (!M.sym) r.flags &= ~128;
            let fk = 0, fb = 0, fm = 0;
            const ident = (pat, c0) => pat.every((d, k) => d === c0(k));
            if (!r.flags && ty <= 1 && r.sample && !r.acts.length) {
                const mi = /^m(\d+)\.0$/.exec(r.sample.pat[0])?.[1];
                if (mi !== undefined && ident(r.sample.pat, k => `m${mi}.${k}`) && plainAddr(ics[+mi])) { const ic = ics[+mi]; fk = ic.kind === 2 ? 1 : 2; fb = ic.kind === 2 ? romBase.get(ic.i) : ic.X; fm = memMask(ic); }
            }
            if (!r.flags && ty === 2 && r.acts.length === 1 && r.acts[0].kind === 'ram' && ident(r.acts[0].pat, k => 'z' + (DB + k)) && plainAddr(ics[r.acts[0].ic])) { const ic = ics[r.acts[0].ic]; fk = 3; fb = ic.X; fm = memMask(ic); }
            if (!i88) for (const [b, nm] of [[2, '/WAIT'], [4, '/NMI'], [5, '/BUSREQ']]) if (z.ins.has(b) && !((r.ctl.v >> b) & 1) && !report.warnings.includes(nm)) report.warnings.push(nm);
            maxTail = Math.max(maxTail, r.tail);
            // 8088 の版: 近道で読み書きするメモリ（位置とマスクの組）に番号を付けて、表の語の bit 29〜31 に入れる（シェーダーの側は、番号から定数の表を引く）。8 組を超えたら近道にしない
            let rid = 0;
            if (i88 && fk) { rid = regions.findIndex(g => g.fb === fb && g.fm === fm); if (rid < 0) { if (regions.length < 8) { rid = regions.length; regions.push({ fb, fm }); } else { rid = 0; fk = 0; } } }
            return { w: (sp | ac << 8 | rid << 29 | r.flags << 16 | (i88 ? 0 : (((r.ctl.v >> 1) & 1) ^ 1) << 24 | (z.ins.has(3) ? (((r.ctl.v >> 3) & 1) ^ 1) << 25 : 0)) | fk << 26) >>> 0, fb, fm };
        };
        const KM = (1 << K) - 1, regions = [];
        report.sims = 0;
        for (let ty = 0; ty < CYC.length; ty++) {
            let slack = Infinity; const bad = [];
            const put = (key, r, e) => {
                tab[(ty << K) | key] = e.w; tab[NE + ((ty << K) | key)] = e.fb; tab[2 * NE + ((ty << K) | key)] = e.fm;
                if (r.flags) bad.push({ key, flags: r.flags });
            };
            if (!M.sym) {
                for (let key = 0; key < (1 << K); key++) {
                    const r = simulate(M, ty, key);
                    report.sims++;
                    resp[(ty << K) | key] = r;
                    if (r.sample) slack = Math.min(slack, r.sample.slack);
                    put(key, r, entry(ty, r));
                }
            } else {
                // 引き数を全部は試さない: まずどのビットも決めずに追い、結果が決まらなければ、効くビットを 1 つ選んで 0 / 1 に分ける（決まった所で、そのビットの残りの組み合わせをまとめて埋める）。
                // 3 値で追って結果が決まるなら、決めなかったビットがどちらでも同じ結果になる（ゲートも装置も、不定が関わる変化は「障害」として残すので、見落とさない）
                const INDEF = 1 | 4 | 8 | 16 | 64, memo = new Map();
                const sBits = M.keySrc.reduce((m, k, j) => (k.t === 's' ? m | 1 << j : m), 0);       // スイッチは、いつも値を決めて追う
                const prio = [...Array(K).keys()].filter(j => !((sBits >> j) & 1)).reverse();
                const sim = (fixed, val) => {
                    const id = fixed * 4096 + val;
                    if (!memo.has(id)) { memo.set(id, simulate(M, ty, val, KM & ~fixed)); report.sims++; }
                    return memo.get(id);
                };
                const done = (r) => !(r.flags & INDEF) && !r.unk;
                const walk = (fixed, val) => {
                    const r = sim(fixed, val), free = KM & ~fixed;
                    if (!free || done(r)) {
                        const e = entry(ty, r);
                        if (r.sample) slack = Math.min(slack, r.sample.slack);
                        for (let key = 0; key <= KM; key++) if ((key & fixed) === val) put(key, r, e);
                        return;
                    }
                    let pick = -1;
                    for (const j of prio) {
                        if (!((free >> j) & 1)) continue;
                        if (pick < 0) pick = j;
                        if (done(sim(fixed | 1 << j, val)) || done(sim(fixed | 1 << j, val | 1 << j))) { pick = j; break; }
                    }
                    prio.splice(prio.indexOf(pick), 1); prio.unshift(pick);       // 効いたビットは、次も先に試す
                    walk(fixed | 1 << pick, val);
                    walk(fixed | 1 << pick, val | 1 << pick);
                };
                for (let sv = 0; sv <= KM; sv++) if ((sv & ~sBits) === 0) walk(sBits, sv);
            }
            report.cycles.push({ name: CYC[ty].name, slackNs: Number.isFinite(slack) ? +slack.toFixed(2) : null, faults: bad });
        }
        // 応答の中身（線の時刻表など。画面の電圧と、障害の説明に使う）。8088 の基板では、要る所だけをその場で追う
        const respMemo = new Map();
        const respAt = (idx) => { if (!M.sym) return resp[idx]; if (!respMemo.has(idx)) respMemo.set(idx, simulate(M, idx >> K, idx & KM)); return respMemo.get(idx); };
        // 画面用（線の時刻表）。8088 の基板では、引き数の組み合わせ（アドレスの下位ビットなど）ごとに追い直すと、1 コマに何十 ms もかかる。そこで:
        //   - まだ追っていない組み合わせは、1 回の表示につき bud.n 個までその場で追う（1 個 数 ms）
        //   - それを超えた分は、「そのサイクルの結果に効かないビットを決めずに追ったもの」で代える。アドレスの線は式のまま（表示のときに実際の値を入れる）なので正しく出る。
        //     効かないビットだけで決まる線（メモリのサイクルの間の、I/O のデコーダの出力など）は「変化なし」になる。同じ組み合わせがもう一度出れば、正しいものに置き換わる
        const symMemo = new Map(), sAll = M.keySrc.reduce((m, k, j) => (k.t === 's' ? m | 1 << j : m), 0);
        const respView = (idx, bud) => {
            if (!M.sym) return resp[idx];
            if (respMemo.has(idx)) return respMemo.get(idx);
            if (bud.n > 0) { bud.n--; return respAt(idx); }
            const ty = idx >> K, m = kmask[ty] | sAll, id = (ty << K) | (idx & m);
            if (!symMemo.has(id)) symMemo.set(id, simulate(M, ty, idx & m, KM & ~m));
            return symMemo.get(id);
        };
        // そのサイクルで起きる書き込み（種類と IC だけ。表の語から引く）
        const actsMemo = [];
        const actsOf = (idx) => { if (!M.sym) return resp[idx].acts; const ac = (tab[idx] >> 8) & 255; return (actsMemo[ac] ??= JSON.parse(acts[ac])); };
        report.tailNs = +maxTail.toFixed(2);
        report.warnings = report.warnings.map(nm => `${nm} が Low になる場合がある（この版は ${nm} を見ていない）`);
        const latches = ics.filter(ic => ic.kind === 1 && ic.variant !== 2 && !ic.alatch);
        // 装置が実行時に見る足（SD カードの CS・SCK・MOSI）: ラッチの出力か、決まった値に直結していること
        const levelOf = (ic) => [0, 1, 2].map((ib) => {
            const s = ic.ins.get(ib);
            if (!s) return 'c1';
            if (s.net === undefined) return 'c' + s.c;
            const n = nets.get(s.net);
            if (!n.drivers.length) return 'c' + n.pull;
            const d = n.drivers[0];
            if (n.drivers.length === 1 && ics[d.ic].kind === 1 && ics[d.ic].variant !== 2) return `q${d.ic}.${d.ob}`;
            throw new Error('createProc: SD カードの足が、ラッチの出力に直結していません（未対応）');
        });
        const hasVKey = M.keySrc.some(k => k.t === 'v');
        // 実行時に見る足（'level'）の式。休みの状態で届いている値の書き方（simulate の lvD）から作る。バスサイクルで変わる値（アドレスやメモリ）は使えない
        const lvExpr = (ic, ib, what) => {
            const d = respAt(0).lvD.get(`${ic.i}.${ib}`) ?? 'c1';
            if (/[zmqXC]/.test(d)) throw new Error(`createProc: ${what} が、バスサイクルによって変わる値（${d}）につながっています（未対応）`);
            return pexpr([d]).expr;
        };
        const pors = M.devs.filter(ic => ic.kind === 13);
        const porHold = (ic) => Math.max(1, Math.ceil(ic.half / M.half));      // 出力を High にしておく長さ（半周期の数）
        // タイマつき（表の先頭の語 = 周期 [ns]）: 状態 4 = 次に割り込みの要求を立てる時刻、5 = 要求（出力 bit 1）。要求は 8088 の /INTA のサイクルで下げる（i8bus7）
        const porPer = (ic) => (M.def[ic.lut] ? Math.max(1, Math.round(M.def[ic.lut] / M.half)) : 0);
        const porNow = (ic) => `dv${ic.i} = u32(i32(hc - icState[base + ${ic.X + 3}u]) < 0)${porPer(ic) ? ` | ((icState[base + ${ic.X + 5}u] & 1u) << 1u)` : ''};`;
        const porTick = (ic) => (porPer(ic) ? `if (i32(hc - icState[base + ${ic.X + 3}u]) < 0) { icState[base + ${ic.X + 4}u] = icState[base + ${ic.X + 3}u] + ${porPer(ic)}u; icState[base + ${ic.X + 5}u] = 0u; } else { for (var g = 0u; g < 65536u && i32(hc - icState[base + ${ic.X + 4}u]) >= 0; g++) { icState[base + ${ic.X + 4}u] += ${porPer(ic)}u; icState[base + ${ic.X + 5}u] = 1u; } } nx = min(nx, icState[base + ${ic.X + 4}u] - hc); ` : '');
        const cfDa = (ic) => pexpr(addrDescs(ic, 8, 11)).expr;                 // CF カードのレジスタの番号（DA0〜DA2）
        if (M.devs.filter(ic => ic.kind === 9).length > 1) throw new Error('createProc: CF カードが 2 枚以上あります（1 枚まで）');
        // CF カード: /RESET の足を伝え、レジスタの「読んだら見える値」（cfv）を作り直す。cfAfter = 読み書きしたあと（BSY が明ける時刻を、次に確かめる時刻に入れる）
        const cfSync = (ic) => `cfpLevel(base + ${ic.X}u, ${lvExpr(ic, 15, 'CF カードの /RESET')}); cfpView(base + ${ic.X}u, ${ic.lut}u);`;
        const cfBusy = (ic, v) => `if (icState[base + ${ic.X + 25}u] != 0u) { ${v} }`;
        const cfAfter = M.devs.filter(ic => ic.kind === 9).map(ic => `    if (cfd != 0u) { cfd = 0u; cfpView(base + ${ic.X}u, ${ic.lut}u); ${cfBusy(ic, `if (i32(icState[base + ${ic.X + 24}u] - tEvt) < 0) { tEvt = icState[base + ${ic.X + 24}u]; }`)} }`).join('\n');
        const devInit = (ic) => (ic.kind === 6 ? `dv${ic.i} = ftOut(base + ${ic.X}u);`
            : ic.kind === 7 ? `dv${ic.i} = sdPins(base + ${ic.X}u, ${M.def[ic.lut]}u, ${patExpr(levelOf(ic)).expr});`
            : ic.kind === 9 ? `dv${ic.i} = 0u; ${cfSync(ic)}`
            // 電源投入のリセット: 始めてのとき、またはスイッチを押している間（入力が Low）は、出力を下げる時刻を先へ延ばす
            : `if ((icState[base + ${ic.X + 2}u] & 0x40000000u) == 0u) { icState[base + ${ic.X + 3}u] = hc + ${porHold(ic)}u; } if ((${lvExpr(ic, 0, 'リセットの部品の入力')}) == 0u) { icState[base + ${ic.X + 3}u] = tgt + ${porHold(ic)}u; } ${porNow(ic)}`);
        // 時刻で変わるもの（evt）: リセットの出力、それを見ている CF カードと CPU の足
        const pins88 = i88 ? `RSTX = ${lvExpr(z, 1, '8088 の RESET')}; INTRX = ${lvExpr(z, 3, '8088 の INTR')}; { let nl = ${lvExpr(z, 4, '8088 の NMI')}; NMIL = (NMIL & 2u) | select(0u, 2u, nl == 1u && (NMIL & 1u) == 0u) | nl; } TESTX = ${lvExpr(z, 5, '8088 の /TEST')};` : '';
        if (i88 && (respAt(0).lvD.get(`${z.i}.2`) ?? 'c1') !== 'c1') report.warnings.push('READY が High に決まっていない（この版は READY を見ていない。待ちは入らない）');
        const evtDev = [...pors.map(ic => `    ${porTick(ic)}${porNow(ic)} if (dv${ic.i} != 0u) { nx = min(nx, icState[base + ${ic.X + 3}u] - hc); }`),
            ...M.devs.filter(ic => ic.kind === 9).map(ic => `    ${cfSync(ic)} ${cfBusy(ic, `nx = min(nx, icState[base + ${ic.X + 24}u] - hc);`)}`), pins88 ? `    ${pins88}` : ''].filter(Boolean).join('\n');
        const sampCases = samps.map((j, id) => {
            const p = pexpr(JSON.parse(j));
            const wide = p.mems.length === 1 && p.expr === `(m${p.mems[0]} & 255u)`;
            // CF カードのデータが載るとき: 読まれるレジスタの値を出す（状態は変えない。進めるのは、あとの cfrd）。値は、命令の区切りで作り直した控え（cfv）から取る。
            // BSY が明けるのは、明ける時刻を過ぎた最初の命令の区切り（1 命令ぶん遅れて見えることがある）
            const cf = p.devs.filter(i => ics[i].kind === 9).map(i => `dv${i} = cfv[(${cfDa(ics[i])}) & 7u];`);
            return `        case ${id}u { ${[...cf, ...p.mems.map(i => `let m${i} = ${memRead(i, wide)};`)].join(' ')} return ${p.expr}; }`;
        });
        // サイクルの種類ごとに、応答を左右する引き数のビットだけを残すマスク（命令の読み出しは I/O のデコードのビットによらない、など）。
        // 表を引く位置が変わらない間は、前に引いた語をそのまま使える
        const kmask = CYC.map((_, ty) => {
            let m = 0;
            for (let j = 0; j < K; j++) for (let key = 0; key < (1 << K); key++) if (tab[(ty << K) | key] !== tab[(ty << K) | (key ^ (1 << j))]) { m |= 1 << j; break; }
            return m;
        });
        report.keyMask = kmask.map((m, ty) => `${CYC[ty].name}: ${M.keySrc.filter((_, j) => (m >> j) & 1).map((_, j2, a) => report.keys[M.keySrc.indexOf(a[j2])]).join('、') || '（なし）'}`);
        const hasQKey = M.keySrc.some(k => k.t === 'q');
        // サイクルの種類ごとに、そこで出てくる「出どころ」だけを並べる（8088 の版が使う。バスサイクルを書いた所ごとに展開されるので、関係ない場合分けを持たせない）
        const sampOf = CYC.map((_, ty) => { const ids = new Set(); for (let key = 0; key <= KM; key++) ids.add(tab[(ty << K) | key] & 0xff); return sampCases.filter((_, id) => ids.has(id)); });
        const actCases = acts.map((j, id) => {
            if (!id) return '';
            const st = JSON.parse(j).map(a => {
                const p = pexpr(a.pat), pre = p.mems.map(i => `let m${i} = ${memRead(i)};`).join(' ');
                if (a.kind === 'ram') return `${pre} icState[base + ${ics[a.ic].X}u + (${memAddr(ics[a.ic])})] = ${p.expr};`;
                if (a.kind === 'dev') {
                    const Xd = `base + ${ics[a.ic].X}u`, vk = hasVKey ? ' kst = keyStatic();' : '';
                    if (a.ev === 'cfrd') return `cfpRd(${Xd}, ${p.expr}); cfd = 1u;`;
                    if (a.ev === 'cfwr') return `${pre} { let cw = ${p.expr}; cfpWr(${Xd}, ${ics[a.ic].lut}u, (cw >> 8u) & 7u, cw & 0xffu); cfd = 1u; }`;
                    return a.ev === 'rd' ? `ftRead(${Xd}); dv${a.ic} = ftOut(${Xd});${vk}` : `${pre} if (ftWrite(${Xd}, ${p.expr})) { stop = 1u; } dv${a.ic} = ftOut(${Xd});${vk}`;
                }
                // ラッチに書いたら、その出力を見ている装置（SD カード）を進める。進めるのは命令の終わり（1 か所。ここに書くと、バスサイクルを呼ぶ所の数だけシェーダーが膨らむ）
                const sd = M.devs.some(d => d.kind === 7 && levelOf(d).some(x => x.startsWith(`q${a.ic}.`)));
                return `${pre} aux = q${a.ic}; q${a.ic} = ${p.expr};${sd ? ' pend = 1u;' : ''}${hasQKey ? ' kst = keyStatic();' : ''}`;
            });
            return `        case ${id}u { ${st.join(' ')} }`;
        }).filter(Boolean);
        const keyTerm = (k, j) => { const e = k.t === 'a' ? `((addr >> ${k.b}u) & 1u)` : k.t === 's' ? `((sw >> ${k.idx}u) & 1u)` : k.t === 'o' ? `(ov${k.ic} & 1u)` : k.t === 'v' ? `((dv${k.ic} >> ${k.ob}u) & 1u)` : `((q${k.ic} >> ${k.ob}u) & 1u)`; return j ? `(${e} << ${j}u)` : e; };
        // アドレスの分は、続いたビットをまとめて取り出す（バスサイクルごとに計算するので、演算の数を減らす）
        const aRuns = [];
        M.keySrc.forEach((k, j) => {
            if (k.t !== 'a') return;
            const r = aRuns[aRuns.length - 1];
            if (r && r.b + r.len === k.b && r.j + r.len === j) r.len++; else aRuns.push({ b: k.b, j, len: 1 });
        });
        const keyAddr = aRuns.map(r => { const e = `((addr >> ${r.b}u) & ${(2 ** r.len - 1) << r.j}u)`; return r.b === r.j ? `(addr & ${((2 ** r.len - 1) << r.j) >>> 0}u)` : r.b > r.j ? `((addr >> ${r.b - r.j}u) & ${((2 ** r.len - 1) << r.j) >>> 0}u)` : `((addr << ${r.j - r.b}u) & ${((2 ** r.len - 1) << r.j) >>> 0}u)`; }).join(' | ') || '0u';
        const keyStat = M.keySrc.map((k, j) => (k.t !== 'a' ? keyTerm(k, j) : null)).filter(Boolean).join(' | ') || '0u';
        const devPend = M.devs.filter(d => d.kind === 7).map(d => devInit(d)).join(' ') + (hasVKey ? ' kst = keyStatic();' : '');
        return { M, resp, respAt, respView, actsOf, regions, tab, samps, acts, report, latches, pors, code: { sampOf, sampCases, actCases, keyAddr, keyStat, devInit, devPend, kmask, NE, CT, evtDev, cfAfter, hasEvt: M.periodic.length > 0 || pors.length > 0 || i88 } };
    }

    // ---------------------------------------------------------------- シェーダー
    // 状態（flattenIcs の並びのまま。Z80 の種類ごとの状態 Z から）: 0〜7 レジスタ、8 PC、11 障害で止まった印、12 今の時刻（半周期の数、32 ビットで一周）、
    //   13 ここまで進めと言われた時刻、19 HALT 中、22 実行し終えた命令の数、23 実行中の命令の番地、24〜87 実行の記録
    const RING = 128, RING_SPAN = 320, LOG_SPAN = 2048;
    // 主ループ（Z80）
    const mainZ80 = (B, o) => { const CYC = B.M.CYC; return /* wgsl */ `
@compute @workgroup_size(${o.WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let m = gid.x;
    if (m >= ${o.copies}u) { return; }
    base = m * ${o.STATE}u;
    let Z = base + ${B.M.z.X}u;
    tgt = icState[Z + 13u] + ctl[0];
    icState[Z + 13u] = tgt;
    if (icState[Z + 11u] != 0u) { return; }
    rlo = icState[Z] | (icState[Z + 1u] << 8u) | (icState[Z + 2u] << 16u) | (icState[Z + 3u] << 24u);
    rhi = icState[Z + 4u] | (icState[Z + 5u] << 8u) | (icState[Z + 6u] << 16u) | (icState[Z + 7u] << 24u);
    alo = icState[Z + 91u]; ahi = icState[Z + 92u];
    PC = icState[Z + 8u]; SP = icState[Z + 88u]; IX = icState[Z + 89u]; IY = icState[Z + 90u];
    RI = icState[Z + 93u]; RR = icState[Z + 94u]; IFF = icState[Z + 95u]; HALT = icState[Z + 19u];
    WZ = 0u; TT = 0u; IDX = 0u; OP = 0u; DIN = 0u;
    var nlog = icState[Z + 22u]; var ipc = icState[Z + 23u];
    hc = icState[Z + 12u];
    sw = ctl[1];
    let lg = ctl[2] == 0u;              // 命令の記録（実行ログ用）を残すか。実時間の段では画面が止める（速すぎて読めないし、残す区間は 1 命令ごとに確かめるので遅い）
    fault = 0u; aux = 0u; stop = 0u; BF = 0u; pend = 0u; nq = 0u;
    rci = NOROM; rcw = 0u; nr = 0u;
${CYC.map((_, ty) => `    ci${ty} = 0xffffffffu; ce${ty} = 0u; cf${ty} = 0u; cb${ty} = 0u; cm${ty} = 0u;`).join('\n')}
    rec = m == 0u;
    rp = ring[0];
${B.latches.map(ic => `    q${ic.i} = icState[base + ${ic.X}u] & 0xffu;`).join('\n')}
${B.M.devs.map(ic => `    ${B.code.devInit(ic)}`).join('\n')}
${B.M.periodic.map(ic => `    ov${ic.i} = icState[base + ${ic.X + 1}u] & 1u; ot${ic.i} = icState[base + ${ic.X}u];\n    if ((icState[base + ${ic.X + 1}u] & 0x40000000u) == 0u) { ov${ic.i} = 0u; ot${ic.i} = hc + ${ic.P}u; }`).join('\n')}
    kst = keyStatic();
    tEvt = hc + 0x7fffffffu;
    ${B.code.hasEvt ? 'evt();' : ''}
    // /RESET は、命令を実行する前にも見る（押している間は 1 命令も進めない）: 今の PC で M1 の表を引いて、/RESET の印だけ取る
    { let addr = PC; BF = tab[(kst | ${B.code.keyAddr}) & ${B.code.kmask[0]}u] & 0x1000000u; }
    if (icState[Z + 98u] == 0u) {
        // 電源投入: SP と AF は FFFFh（実物と同じ）
        icState[Z + 98u] = 1u; SP = 0xffffu; wAF(0xffu, 0xffu);
    }
    // 主な輪: 1 回 = 1 命令。めったにないこと（終わり、発振器、記録の切り替え、装置、リセット、HALT、割り込み）は、まとめて 1 つの分岐で確かめる:
    //   rare = 前の命令が残した印、tChk = 次に時刻で確かめる所（終わり、記録を始める所、発振器が反転する所のうち一番近いもの）
    var tChk = hc;
    var rare = 0u;
    var near = false;
    var ran = false;                    // この呼び出しの中で、もう命令を実行したか
    var hprev = HALT != 0u;             // 前の命令のあとも HALT 中だった
    for (var guard = 0u; guard < 0x7fffffffu; guard++) {
        if (i32(hc - tChk) >= 0 || rare != 0u) {
            if (nq != 0u) { flush(); }
            ${B.M.devs.some(d => d.kind === 7) ? `if (pend != 0u) { pend = 0u; ${B.code.devPend} }` : ''}
            if (ran) {
                let halted = HALT != 0u;
                if (halted && hprev) { nlog -= 1u; }                    // HALT 中の読み直しは、命令に数えない
                else if (near) { icState[Z + 24u + ((nlog - 1u) & 63u)] = ipc | (A() << 16u) | (R8(0u) << 24u); }
                hprev = halted;
            }
            let left = i32(tgt - hc);
            if ((BF & 0x1000000u) != 0u) {
                // /RESET が Low: 0 番地から。離すまで進まない（スイッチは 1 回のディスパッチの間は変わらない）
                PC = 0u; HALT = 0u; IFF = 0u; RI = 0u; RR = 0u; SP = 0xffffu; wAF(0xffu, 0xffu); ipc = 0u; hprev = false;
                if (rec) { aux = 0u; note(hc, 9u, 0u, 0u, 0u); }
                hc += u32(max(left - 8, 0) + 7) / 8u * 8u;
                BF = 0u;
            } else if (ran && (BF & 0x2000000u) != 0u && (IFF & 0x11u) == 1u) {
                // 割り込みを受け付ける（/INT が Low、IFF1 が立っている、EI の直後ではない）。後回しにしたサイクルは、輪の頭に戻って片づける
                let y = 0u; let z = 0u; let p = 0u;
${Z80.procInt}
                hprev = false; ran = false; rare = 1u;
                continue;
            } else if (ran && HALT != 0u) {
                // HALT: 同じ番地を読み続ける。割り込みが来ていなければ、言われた時刻の手前まで飛ばす（終わりの近くは飛ばさず、読み続けている様子を画面に出す）
                hc += u32(max(min(left - 8 - ${RING_SPAN}, i32(tEvt - hc)), 0) + 7) / 8u * 8u;
            }
            ${B.M.periodic.length ? 'if (i32(hc - tEvt) >= 0) { evt(); }' : ''}
            let l2 = i32(tgt - hc);
            if (l2 <= 0 || stop != 0u) { break; }
            // 終わりが近いときだけ、画面用の記録（バスサイクルと命令）を残す。記録を残す間は近道を通さない（覚えている表の語を捨てて、引き直させる）
            let nr2 = u32(rec && l2 <= ${RING_SPAN});
            if (nr2 != nr) { nr = nr2; ${CYC.map((_, ty) => `ci${ty} = 0xffffffffu;`).join(' ')} }
            near = lg && l2 <= ${LOG_SPAN};
            var nx = l2;
            if (lg && !near) { nx = l2 - ${LOG_SPAN}; } else if (rec && nr == 0u) { nx = l2 - ${RING_SPAN}; }
            ${B.M.periodic.length ? 'nx = min(nx, max(i32(tEvt - hc), 1));' : ''}
            tChk = hc + u32(nx);
        }
        IDX = 0u; IFF = IFF & 0xfu;
        ipc = PC;
        OP = bus0(PC, 0u);
        PC = (PC + 1u) & 0xffffu; RR += 1u;
        var cls = pageCls(0u);
        var again = false;
        var k = 0u;
        loop {
            again = false;
            let y = (OP >> 3u) & 7u; let z = OP & 7u; let p = y >> 1u;
${Z80.procTree('zl', ['INT'])}
            k++;
            if (!again | (k >= 8u)) { break; }
        }
        nlog++;
        ran = true;
        // めったにないことの印: 装置を進める、HALT 中、/RESET が Low、受け付けられる割り込み、命令の記録を残す区間、止まる
        rare = nq | pend | HALT | stop | u32(near) | ((BF >> 24u) & 1u) | ((BF >> 25u) & IFF & ~(IFF >> 4u) & 1u);
    }
    for (var r = 0u; r < 8u; r++) { icState[Z + r] = R8(r); }
    icState[Z + 8u] = PC; icState[Z + 19u] = HALT; icState[Z + 22u] = nlog; icState[Z + 23u] = ipc;
    icState[Z + 88u] = SP; icState[Z + 89u] = IX; icState[Z + 90u] = IY; icState[Z + 91u] = alo; icState[Z + 92u] = ahi;
    icState[Z + 93u] = RI; icState[Z + 94u] = RR; icState[Z + 95u] = IFF;
    icState[Z + 12u] = hc; icState[Z + 11u] = fault;
${B.latches.map(ic => `    icState[base + ${ic.X}u] = q${ic.i};`).join('\n')}
${B.M.devs.filter(ic => ic.kind === 6).map(ic => `    icState[base + ${ic.X + 5}u] = dv${ic.i};`).join('\n')}
${B.M.periodic.map(ic => `    icState[base + ${ic.X}u] = ot${ic.i}; icState[base + ${ic.X + 1}u] = ov${ic.i} | 0x40000000u;`).join('\n')}
    if (rec) { ring[0] = rp; ring[1] = hc; ring[2] = tgt; }
}`; };
    // 主ループ（8088）。状態（8088 の種類ごとの状態 Z から）は sim/i8088.js の icI88 と同じ並び。高速版だけが使うのは 96 = 今の時刻、97 = ここまで進めと言われた時刻、98 = 障害、99 = 初期化の印
    const main88 = (B, o) => { const CYC = B.M.CYC; return /* wgsl */ `
// 8088 のレジスタをリセットの値にする（CS = FFFFh、ほかは 0）
fn rst88() {
    i8_g0 = 0u; i8_g1 = 0u; i8_g2 = 0u; i8_g3 = 0u; i8_SES = 0u; i8_SCS = 0xffffu; i8_SSS = 0u; i8_SDS = 0u; i8_IP = 0u; i8_FL = 0u;
    i8_MRM = 0u; i8_EA = 0u; i8_ESEG = 0u; i8_TT = 0u; i8_TU = 0u; i8_SEGO = 0u; i8_REPF = 0u; i8_INH = 0u; i8_LP = 0u; i8_IPC = 0u; i8_PV = 0u; i8_DISP = 0u; i8_OP = 0u; i8_HALT = 0u;
}
@compute @workgroup_size(${o.WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let m = gid.x;
    if (m >= ${o.copies}u) { return; }
    base = m * ${o.STATE}u;
    let Z = base + ${B.M.z.X}u;
    tgt = icState[Z + 97u] + ctl[0];
    icState[Z + 97u] = tgt;
    if (icState[Z + 98u] != 0u) { return; }
    i8_g0 = icState[Z + 14u]; i8_g1 = icState[Z + 15u]; i8_g2 = icState[Z + 16u]; i8_g3 = icState[Z + 17u];
    i8_SES = icState[Z + 18u] & 0xffffu; i8_SCS = icState[Z + 18u] >> 16u; i8_SSS = icState[Z + 19u] & 0xffffu; i8_SDS = icState[Z + 19u] >> 16u;
    i8_IP = icState[Z + 20u]; i8_FL = icState[Z + 21u]; i8_MRM = icState[Z + 22u]; i8_EA = icState[Z + 23u]; i8_ESEG = icState[Z + 24u]; i8_TT = icState[Z + 25u]; i8_TU = icState[Z + 26u];
    { let pf = icState[Z + 27u]; i8_SEGO = pf & 0xffu; i8_REPF = (pf >> 8u) & 0xffu; i8_INH = (pf >> 16u) & 0xffu; i8_LP = pf >> 24u; }
    i8_IPC = icState[Z + 29u]; i8_PV = icState[Z + 30u]; i8_DISP = icState[Z + 31u]; i8_OP = icState[Z + 10u]; i8_HALT = icState[Z + 8u]; i8_DIN = 0u; i8_IRQP = 0u; i8_PINS = 0u;
    var nlog = icState[Z + 12u]; var ipc = icState[Z + 13u];
    NMIL = icState[Z + 28u]; RSTX = 0u; INTRX = 0u; TESTX = 0u; cfd = 0u; i8rep = 0u; i8ia = 0u;
    // 99 番: 0 = まだ 1 度も動かしていない（電源投入）、1 = 動いている、2 = リセット中（RESET が下がるのを待っている）
    var inRst = icState[Z + 99u] != 1u;
    if (icState[Z + 99u] == 0u) { rst88(); }
    hc = icState[Z + 96u];
    sw = ctl[1];
    let lg = ctl[2] == 0u;
    fault = 0u; aux = 0u; stop = 0u; BF = 0u; pend = 0u; nq = 0u;
    rci = NOROM; rcw = 0u; nr = 0u;
    rec = m == 0u;
    rp = ring[0];
${B.latches.map(ic => `    q${ic.i} = icState[base + ${ic.X}u] & 0xffu;`).join('\n')}
${B.M.devs.map(ic => `    ${B.code.devInit(ic)}`).join('\n')}
${B.M.periodic.map(ic => `    ov${ic.i} = icState[base + ${ic.X + 1}u] & 1u; ot${ic.i} = icState[base + ${ic.X}u];\n    if ((icState[base + ${ic.X + 1}u] & 0x40000000u) == 0u) { ov${ic.i} = 0u; ot${ic.i} = hc + ${ic.P}u; }`).join('\n')}
    kst = keyStatic();
    evt();
    // 主な輪: 1 回 = 1 命令（か、割り込みの受け付け 1 回）。めったにないこと（終わり、リセット、割り込み、HLT、記録の切り替え、時刻で変わるもの）は、まとめて 1 つの分岐で確かめる
    var tChk = hc;
    var rare = 1u;
    var near = false;
    var irq = 0u;                       // 0 でなければ、次は命令を読まずに、この種類（割り込みの受け付け）を実行する
    for (var guard = 0u; guard < 0x7fffffffu; guard++) {
        if (i32(hc - tChk) >= 0 || rare != 0u) {
            if (nq != 0u) { flush(); }
            ${B.M.devs.some(d => d.kind === 7) ? `if (pend != 0u) { pend = 0u; ${B.code.devPend} }` : ''}
            if (i32(hc - tEvt) >= 0) { evt(); }
            let left = i32(tgt - hc);
            if (RSTX != 0u) {
                // RESET が High: レジスタを戻して、下がる時刻（か、言われた時刻）まで飛ばす
                rst88(); inRst = true; NMIL = NMIL & 1u; irq = 0u;
                if (rec) { aux = 0u; note(hc, 9u, 0u, 0u, 0u); }
                hc += u32(max(min(left, i32(tEvt - hc)), 0) + 1) / 2u * 2u;
                if (i32(tgt - hc) <= 0 || stop != 0u) { break; }
                rare = 1u;
                continue;
            }
            if (inRst) { inRst = false; hc += 8u; }       // リセットが明けてから 4 クロックあとに、FFFF0h から読み始める
            if ((NMIL & 2u) != 0u) { NMIL = NMIL & 1u; i8_HALT = 0u; irq = ${I88.CLS.INT_NMI}u; }
            else if (i8_INH == 0u && INTRX != 0u && (i8_FL & 0x200u) != 0u) { i8_HALT = 0u; irq = ${I88.CLS.INT_HW}u; }
            else if (i8_HALT != 0u) {
                // HLT: 割り込みが来るまで何もしない。足が変わりうる時刻（か、言われた時刻）まで飛ばす
                hc += u32(max(min(left, i32(tEvt - hc)), 0) + 1) / 2u * 2u;
                if (i32(tgt - hc) <= 0 || stop != 0u) { break; }
                rare = 1u;
                continue;
            }
            let l2 = i32(tgt - hc);
            if (l2 <= 0 || stop != 0u) { break; }
            // 終わりが近いときだけ、画面用の記録（バスサイクルと命令）を残す。記録を残す間は近道を通さない
            nr = u32(rec && l2 <= ${RING_SPAN});
            near = lg && l2 <= ${LOG_SPAN};
            var nx = l2;
            if (lg && !near) { nx = l2 - ${LOG_SPAN}; } else if (rec && nr == 0u) { nx = l2 - ${RING_SPAN}; }
            nx = min(nx, max(i32(tEvt - hc), 1));
            tChk = hc + u32(nx);
        }
        var cls = irq;
        let isInt = irq != 0u;
        if (isInt) { irq = 0u; }
        else {
            i8_SEGO = 0u; i8_REPF = 0u; i8_INH = 0u;
            i8_IRQP = u32((NMIL & 2u) != 0u || (INTRX != 0u && (i8_FL & 0x200u) != 0u));
            i8_PINS = (INTRX << 3u) | (TESTX << 5u);
            ipc = (i8_SCS << 16u) | i8_IP; i8_IPC = i8_IP;
            i8_OP = bus0(i8_LIN(i8_SCS, i8_IP), 0u); i8_DIN = i8_OP;
            i8_IP = (i8_IP + 1u) & 0xffffu;
            cls = i8cls(0u);
        }
        // 命令を選ぶ輪。前置バイトのあとと、繰り返す命令（REP）の 1 回ごとに回る。繰り返しの 1 回ごとに、後回しにした書き込みを片づける（次の回が、書いた所を読むことがある）
        var again = true;
        i8rep = 0u;
        for (var g = 0u; again && (g < 16u || i8rep != 0u); g++) {
            again = false;
            if (nq != 0u) { flush(); }
            ${I88.LETS}
            switch cls {
${I88.procCases(true)}
                default { }
            }
        }
        if (!isInt) { if (near) { icState[Z + 32u + (nlog & 63u)] = ipc; } nlog++; }
        // めったにないことの印: 後回しにしたサイクル、装置、HLT 中、止まる、受け付けられる割り込み
        rare = nq | pend | i8_HALT | stop | (INTRX & (i8_FL >> 9u) & (i8_INH ^ 1u) & 1u);
    }
    icState[Z + 14u] = i8_g0; icState[Z + 15u] = i8_g1; icState[Z + 16u] = i8_g2; icState[Z + 17u] = i8_g3;
    icState[Z + 18u] = i8_SES | (i8_SCS << 16u); icState[Z + 19u] = i8_SSS | (i8_SDS << 16u);
    icState[Z + 20u] = i8_IP; icState[Z + 21u] = i8_FL; icState[Z + 22u] = i8_MRM; icState[Z + 23u] = i8_EA; icState[Z + 24u] = i8_ESEG; icState[Z + 25u] = i8_TT; icState[Z + 26u] = i8_TU;
    icState[Z + 27u] = (i8_SEGO & 0xffu) | ((i8_REPF & 0xffu) << 8u) | ((i8_INH & 0xffu) << 16u) | (i8_LP << 24u);
    icState[Z + 29u] = i8_IPC; icState[Z + 30u] = i8_PV; icState[Z + 31u] = i8_DISP; icState[Z + 10u] = i8_OP; icState[Z + 8u] = i8_HALT;
    icState[Z + 12u] = nlog; icState[Z + 13u] = ipc; icState[Z + 28u] = NMIL;
    icState[Z + 96u] = hc; icState[Z + 98u] = fault; icState[Z + 99u] = select(1u, 2u, inRst);
${B.latches.map(ic => `    icState[base + ${ic.X}u] = q${ic.i};`).join('\n')}
${B.M.devs.filter(ic => ic.kind === 6).map(ic => `    icState[base + ${ic.X + 5}u] = dv${ic.i};`).join('\n')}
${B.pors.map(ic => `    icState[base + ${ic.X + 2}u] = dv${ic.i} | 0x40000000u;`).join('\n')}
${B.M.periodic.map(ic => `    icState[base + ${ic.X}u] = ot${ic.i}; icState[base + ${ic.X + 1}u] = ov${ic.i} | 0x40000000u;`).join('\n')}
    if (rec) { ring[0] = rp; ring[1] = hc; ring[2] = tgt; }
}`; };
    // バスサイクルの入り口（8088）。Z80 の版と違い、前に引いた表の語を覚えない: 覚える変数への書き込みが、バスサイクルを書いた 240 か所すべてに展開されて、シェーダーの組み立てが 3 倍遅くなるため。
    // 代わりに毎回、表を 1 語読む。近道（ふつうのメモリの読み書き）の行き先は、表の語の bit 29〜31 の番号で、定数の表（RGB = 位置、RGM = マスク）から引く。
    // 取り込む値は、サイクルの種類ごとの関数で出す（その種類で出てくる場合だけを持つ）。書きのサイクルは、値を取り込まない
    const bus88 = (B, DQ) => {
        const CYC = B.M.CYC, K = B.M.K, rg = (f) => `array<u32, 8>(${Array.from({ length: 8 }, (_, k) => `${B.regions[k]?.[f] ?? 0}u`).join(', ')})`;
        return /* wgsl */ `
const RGB = ${rg('fb')};
const RGM = ${rg('fm')};
${CYC.map((cy, ty) => (cy.sample >= 0 ? `fn samp${ty}(id: u32, addr: u32, dout: u32) -> u32 {
    switch id {
${B.code.sampOf[ty].join('\n')}
        default { return 0xffu; }
    }
}` : '')).join('\n')}
fn busPush(ty: u32, e: u32, addr: u32, dout: u32, din: u32) {
    dq[nq & ${DQ - 1}u] = vec4<u32>(hc, ty | ((dout & 0xffu) << 4u) | (((ty << K) | kst | ${B.code.keyAddr}) << 12u), (addr & 0xfffffu) | ((din & 0xffu) << 24u), e);
    nq++;
}
${CYC.map((cy, ty) => `fn bus${ty}(addr: u32, dout: u32) -> u32 {
    let e = tab[${(ty << K) >>> 0}u | ((kst | ${B.code.keyAddr}) & ${B.code.kmask[ty]}u)];
    let fk = select((e >> 26u) & 7u, 0u, nr != 0u);        // 画面用の記録を残す間は、近道を通さない
${ty === 0 ? `    if (fk == 1u) { hc += 8u; rci = RGB[e >> 29u] + (addr & RGM[e >> 29u]); rcw = tab[rci]; return rcw & 0xffu; }       // 命令の読み出しは、必ず語を読み直す（その語に、命令の種類が入っている）
    rci = NOROM;
    if (fk == 2u) { hc += 8u; return icState[base + RGB[e >> 29u] + (addr & RGM[e >> 29u])]; }`
        : ty === 1 ? `    if (fk == 1u) { hc += 8u; return romRd(RGB[e >> 29u] + (addr & RGM[e >> 29u])); }
    if (fk == 2u) { hc += 8u; return icState[base + RGB[e >> 29u] + (addr & RGM[e >> 29u])]; }`
        : ty === 2 ? `    if (fk == 3u) { hc += 8u; icState[base + RGB[e >> 29u] + (addr & RGM[e >> 29u])] = dout & 0xffu; return 0u; }` : ''}
    let din = ${cy.sample >= 0 ? `samp${ty}(e & 0xffu, addr, dout)` : '0u'};
    if ((((e >> 8u) & 0xffffu) | nr) != 0u) { busPush(${ty}u, e, addr, dout, din); }
    hc += 8u;
    return din;
}`).join('\n')}`;
    };
    const wgslProc = (B, o) => { const CYC = B.M.CYC, sym = B.M.sym, DQ = sym ? 32 : 16, L = sym ? 8 : 6; return /* wgsl */ `
@group(0) @binding(0) var<storage, read> tab: array<u32>;               // 応答の表（サイクルの種類 << K | 引き数）
@group(0) @binding(1) var<storage, read> icDef: array<u32>;             // ROM の中身、命令の表
@group(0) @binding(2) var<storage, read_write> icState: array<u32>;     // 基板ごとの状態（レジスタ、RAM、ラッチ）
@group(0) @binding(3) var<storage, read> ctl: array<u32>;               // [0] 進める半周期の数、[1] スイッチ、[2] 1 = 命令の記録（画面の実行ログ用）を残さない
@group(0) @binding(4) var<storage, read_write> ring: array<u32>;        // 0 枚目の基板の、直近のバスサイクル（画面用）と障害の記録
const K = ${B.M.K}u;
const RB = 16u;
var<private> base: u32;
var<private> hc: u32;           // 今の時刻（半周期の数）
var<private> tgt: u32;
var<private> sw: u32;
var<private> kst: u32;          // 表の引き数のうち、アドレスによらない分
var<private> fault: u32;
var<private> aux: u32;
var<private> rp: u32;
var<private> rec: bool;
var<private> nr: u32;           // 1 = 画面用にバスサイクルを記録する（終わりが近いとき）
var<private> stop: u32;
var<private> BF: u32;           // 直前のバスサイクルの表の語（bit 24 = /RESET が Low、25 = /INT が Low）
var<private> rci: u32;          // 手元にある ROM の語の位置（表の中の位置。NOROM = 無い）
var<private> rcw: u32;          // その語（バイト 3 個 + 先頭のバイトの命令の種類の順位）
// サイクルの種類ごとに、前に引いた表の位置（ci）と語（ce）、近道の種類（cf。記録を残す間は 0）、近道で読み書きするメモリの位置（cb）とマスク（cm）
${CYC.map((_, ty) => `var<private> ci${ty}: u32; var<private> ce${ty}: u32; var<private> cf${ty}: u32; var<private> cb${ty}: u32; var<private> cm${ty}: u32;`).join('\n')}
const NOROM = 0xfffffff0u;
// ROM の 1 バイト。k = 表の中の位置。手元の語に入っていれば、読みに行かない
fn romRd(k: u32) -> u32 {
    let d = k - rci;
    if (d >= 3u) { rci = k; rcw = tab[k]; return rcw & 0xffu; }
    return (rcw >> (d << 3u)) & 0xffu;
}
${B.latches.map(ic => `var<private> q${ic.i}: u32;`).join('\n')}
${B.M.devs.map(ic => `var<private> dv${ic.i}: u32;       // 装置の出力のビット列`).join('\n')}
${B.M.periodic.map(ic => `var<private> ov${ic.i}: u32;       // 発振器の出力\nvar<private> ot${ic.i}: u32;       // 次に反転する時刻`).join('\n')}
var<private> tEvt: u32;         // 次に「時刻で決まる引き数」が変わる時刻
var<private> pend: u32;         // 1 = ラッチの出力が変わった（命令の終わりに、それを見ている装置を進める）
${sym ? 'var<private> cfd: u32; var<private> i8rep: u32; var<private> i8ia: u32; var<private> RSTX: u32; var<private> INTRX: u32; var<private> NMIL: u32; var<private> TESTX: u32;      // 8088 の足（RESET、INTR、NMI の前の値と縁の印、/TEST）' : ''}
fn keyStatic() -> u32 { return ${B.code.keyStat}; }
${B.M.devs.length ? DEV.wgsl : ''}
${B.M.devs.some(d => d.kind === 9) ? DEV.wgslProcCf(B.M.half) : ''}
// 時刻で決まる引き数（発振器の出力）を、今の時刻に合わせる
fn evt() {
    var nx = 0x7fffffffu;
${B.M.periodic.map(ic => `    for (var g = 0u; g < 65536u && i32(hc - ot${ic.i}) >= 0; g++) { ov${ic.i} ^= 1u; ot${ic.i} += ${ic.P}u; }\n    nx = min(nx, ot${ic.i} - hc);`).join('\n')}
${B.code.evtDev}
    tEvt = hc + nx;
    kst = keyStatic();
}
${sym ? I88.wgslCore : Z80.wgslCore}
// CPU が取り込む値（表の「出どころ」の番号ごと）
fn samp(id: u32, addr: u32, dout: u32) -> u32 {
    switch id {
${B.code.sampCases.join('\n')}
        default { return 0xffu; }
    }
}
// バスサイクルで起きる書き込み（RAM、ラッチ）
fn act(id: u32, addr: u32, dout: u32) {
    switch id {
${B.code.actCases.join('\n')}
        default { }
    }
}
fn note(t: u32, ty: u32, len: u32, i: u32, w: u32) {
    let p = RB + 4u * (rp & ${RING - 1}u);
    ring[p] = t; ring[p + 1u] = ty | (len << 4u) | (i << 12u); ring[p + 2u] = w; ring[p + 3u] = aux;
    rp++;
}
// 後回しにしたバスサイクル（書き込み、障害、画面用の記録があるもの）。命令の終わりに、起きた順に片づける。
// その場で片づけないのは、シェーダーの組み立てを速くするため: 関数は呼ぶ所ごとに展開されるので、バスサイクルを書いた 200 か所すべてに書き込みの処理が入ると、組み立てに 20 秒かかる。
// 1 語目 = 始まった時刻、2 語目 = 種類 | 長さ << 4 | 表の位置（マスクする前） << 12、3 語目 = アドレス | 出した値 << 16 | 取り込んだ値 << 24、4 語目 = 表の語。
// Z80 の命令は、書いた所を同じ命令の中で読み直さず、I/O へ書くのは命令の最後のサイクルなので、命令の終わりまで遅らせても結果は変わらない
var<private> dq: array<vec4<u32>, ${DQ}>;
var<private> nq: u32;
fn flush() {
    for (var k = 0u; k < min(nq, ${DQ}u); k++) {
        let d = dq[k];
        let e = d.w; ${sym ? 'let addr = d.z & 0xfffffu; let dout = (d.y >> 4u) & 0xffu;      // 8088: 2 語目の「長さ」の所に、出した値を入れてある（長さはいつも 8）' : 'let addr = d.z & 0xffffu; let dout = (d.z >> 16u) & 0xffu;'}
        aux = 0u;
        if ((e & 0xff00u) != 0u) { act((e >> 8u) & 0xffu, addr, dout); }
        if (nr != 0u) { ${sym ? 'aux = aux | (dout << 8u); note(d.x, d.y & 15u, 8u, d.y >> 12u, d.z);' : 'note(d.x, d.y & 15u, (d.y >> 4u) & 255u, d.y >> 12u, d.z);'} }      // 画面用には、マスクする前の位置を残す（アドレスの線の表示に使う）
${sym ? '        if ((e & 0x800000u) != 0u && rec) { ring[10] = ring[10] + 1u; ring[11] = d.x; ring[12] = d.y >> 12u; ring[13] = addr; }      // 出力のぶつかり: 数えて、最後の 1 回を残す（止めない）' : ''}
        if ((e & ${sym ? '0x7f0000u' : '0xff0000u'}) != 0u && fault == 0u) {
            // 障害: 記録して止まる
            fault = (e >> 16u) & ${sym ? '0x7fu' : '0xffu'};
            ring[4] = fault; ring[5] = d.x; ring[6] = d.y >> 12u; ring[7] = ${sym ? 'addr; ring[9] = dout' : 'd.z & 0xffffffu'}; ring[8] = base / ${o.STATE}u;
            stop = 1u;
        }
    }
    nq = 0u;
${B.code.cfAfter}
}
// バスサイクル 1 回（一般の道）。ty = 0 M1、1 メモリ読み、2 メモリ書き、3 I/O 読み、4 I/O 書き、5 割り込みの受け付け。返り値 = 取り込んだ値
fn busGen(ty: u32, e: u32, addr: u32, dout: u32) -> u32 {
    let din = samp(e & 0xffu, addr, dout);
    let len = ${sym ? '8u' : 'select(select(8u, 6u, ty == 1u || ty == 2u), 14u, ty == 5u)'};
    if ((((e >> 8u) & 0xffffu) | nr) != 0u) {
        dq[nq & ${DQ - 1}u] = vec4<u32>(hc, ty | (${sym ? '(dout & 0xffu)' : 'len'} << 4u) | (((ty << K) | kst | ${B.code.keyAddr}) << 12u), ${sym ? '(addr & 0xfffffu)' : '(addr & 0xffffu) | ((dout & 0xffu) << 16u)'} | ((din & 0xffu) << 24u), e);
        nq++;
    }
    hc += len;
    return din;
}
${sym ? bus88(B, DQ) : ''}
// サイクルの種類ごとの入り口。表を引く位置が前と同じなら、覚えている語を使う（GPU では、メモリを読むのも分岐するのも高い）。
// ふつうのメモリの読み書きは、近道を通る: 分岐 2〜3 回と読み出し 1 回。BF に表の語を残す
${sym ? '' : CYC.map((cy, ty) => `fn fill${ty}(i: u32) { ci${ty} = i; ce${ty} = tab[i]; cb${ty} = tab[${B.code.NE}u + i]; cm${ty} = tab[${2 * B.code.NE}u + i]; cf${ty} = select((ce${ty} >> 26u) & 7u, 0u, nr != 0u); }
fn bus${ty}(addr: u32, dout: u32) -> u32 {
    let i = ${(ty << B.M.K) >>> 0}u | ((kst | ${B.code.keyAddr}) & ${B.code.kmask[ty]}u);
    if (i != ci${ty}) { fill${ty}(i); }
    BF = ce${ty};
${ty === 0 ? `    if (cf0 == 1u) { hc += 8u; rci = cb0 + (addr & cm0); rcw = tab[rci]; return rcw & 0xffu; }       // 命令の読み出しは、必ず語を読み直す（その語に、命令の種類が入っている）
    rci = NOROM;
    if (cf0 == 2u) { hc += 8u; return icState[base + cb0 + (addr & cm0)]; }`
        : ty === 1 ? `    if (cf1 == 1u) { hc += ${L}u; return romRd(cb1 + (addr & cm1)); }
    if (cf1 == 2u) { hc += ${L}u; return icState[base + cb1 + (addr & cm1)]; }`
        : ty === 2 ? `    if (cf2 == 3u) { hc += ${L}u; icState[base + cb2 + (addr & cm2)] = dout & 0xffu; return 0u; }` : ''}
    return busGen(${ty}u, ce${ty}, addr, dout);
}`).join('\n')}
fn idle(t: u32) { hc += 2u * t; }
// 今の OP の命令の種類（順位）。page = 命令の表のページ（0 = 前置なし / DD・FD のあと、1 = CB、2 = ED、3 = DD CB / FD CB）
${sym ? `fn i8cls(page: u32) -> u32 {
    if (page == 0u && rci != NOROM && (rcw & 0xffu) == i8_OP) { return rcw >> 24u; }       // 手元の ROM の語の先頭がこの命令コードなら、種類はその語に入っている
    return tab[${B.code.CT}u + (page << 8u) + i8_OP];
}
// sim/i8088.js のまっすぐなコードが呼ぶ入り口
${[0, 1, 2, 3, 4].map(ty => `fn i8bus${ty}(a: u32, d: u32) -> u32 { return bus${ty}(a & 0xfffffu, d); }`).join('\n')}
// 割り込みの受け付けは 2 回続けて来る。1 回目は読んだ値を使わないので、浮いた線・不定・セットアップ不足の印（表の語の bit 16、21、22）を落とす。2 回目は番号を読むので残す
fn i8bus7(a: u32, d: u32) -> u32 {
    i8ia = i8ia ^ 1u;
${B.pors.filter(ic => B.M.def[ic.lut]).map(ic => `    if (i8ia == 1u) { icState[base + ${ic.X + 5}u] = 0u; dv${ic.i} = dv${ic.i} & 1u; INTRX = 0u; tEvt = hc; }       // /INTA が下がると、タイマの割り込みの要求が下がる`).join('\n')}
    let n0 = nq;
    let v = bus5(a & 0xfffffu, d);
    if (i8ia == 1u && nq != n0) { dq[(nq - 1u) & ${DQ - 1}u].w = dq[(nq - 1u) & ${DQ - 1}u].w & 0xff9effffu; }
    return v;
}
fn i8idle(n: u32) { hc += 2u * n; }` : `fn pageCls(page: u32) -> u32 {
    if (page == 0u) { if (rci != NOROM) { return rcw >> 24u; } }       // ROM から読んだ直後なら、その語に入っている
    return tab[${B.code.CT}u + (page << 8u) + OP];
}`}

${B.M.sym ? main88(B, o) : mainZ80(B, o)}`; };

    // ---------------------------------------------------------------- 画面用: 電圧と電流を式で出す
    // 論理は GPU が出来事（バスサイクル）として決めている。配線の電圧は、そこから次のように作る:
    //   - 配線が落ち着く先の電圧（直流の解）: ネットごと × 「何が決めているか」ごとに、抵抗・LED・スイッチ・IC の出力抵抗の回路を解いて覚えておく（応答の表）
    //   - 切り替わりの形: 切り替わった時刻から、時定数 τ = 出力抵抗 × 配線の容量 + IC の出力のなまり で指数的に近づく。直近の数回の切り替わりを順に重ねる
    //   - 電流: 直流の解の電流 + 配線の容量を充放電した電荷（前の表示からの電圧の差 × 容量）。IC の電源の足には、出力の足が押し出した分と自己消費を足す
    // GPU から読むのは、直近のバスサイクルの記録（種類、アドレス、データ）とラッチの値だけ
    function makeView(B, f) {
        const M = B.M, { ics, nets, z, def, defF, find, floating } = M, TYPE = global.SimEngine.TYPE, half = M.half, XM = 50;
        const netNodes = new Map(), netParts = new Map();
        for (let n = 0; n < f.N; n++) if (floating(n)) { const r = find(n); if (!netNodes.has(r)) netNodes.set(r, []); netNodes.get(r).push(n); }
        for (let p = 0; p < f.EP; p++) {
            const t = f.partType[p];
            if (t !== TYPE.RESISTOR && t !== TYPE.DIODE && t !== TYPE.SWITCH) continue;
            const r = floating(f.partA[p]) ? find(f.partA[p]) : floating(f.partB[p]) ? find(f.partB[p]) : -1;
            if (r < 0) continue;
            if (!netParts.has(r)) netParts.set(r, []);
            netParts.get(r).push(p);
        }
        const pinPart = new Map();
        for (const ic of ics) {
            // 反転に直した NMOS は、IC の表（def）に無い。電気の性質は CPU のものを借りる（電源の足は無い）
            if (ic.pseudo) { ic.el = { ...z.el, icc: 0, vccPart: -1, gndPart: -1 }; continue; }
            const i = ic.i; let vccPart = -1, gndPart = -1, vccNode = NONE;
            for (let p = 0; p < def[8 * i + 1]; p++) {
                const o = def[8 * i] + 4 * p, role = def[o + 1], bit = def[o + 2], part = def[o + 3];
                if (role === 1 || role === 4) pinPart.set(`${i}.${bit & 0xff}`, part);
                if (role === 2) { vccPart = part; vccNode = def[o]; }
                if (role === 3) gndPart = part;
            }
            const vcc = vccNode !== NONE && !floating(vccNode) ? f.nodeFixed[vccNode] : 5;
            ic.el = { vcc, vH: vcc - defF[ic.par + 5], vL: defF[ic.par + 7], gH: defF[ic.par + 4], gL: defF[ic.par + 6], slew: defF[ic.par + 1],
                icc: 0.5 * (defF[ic.par + 10] + defF[ic.par + 11]), vccPart, gndPart };
        }
        const vdd = Math.max(...Array.from(f.nodeFixed));
        // ネットの直流の解。how = 何が決めているか（simulate の resolveHow）、level = 1 / 0（IC の出力のとき）
        const memo = new Map();
        function dc(root, how, level) {
            const key = `${root}|${how}|${level}`;
            if (memo.has(key)) return memo.get(key);
            const nodes = netNodes.get(root) ?? [], n = nodes.length, ix = new Map(nodes.map((x, i) => [x, i])), parts = netParts.get(root) ?? [];
            let drv = null;
            if (how[0] === 'd') {
                const [i, ob] = how.slice(1).split('.').map(Number), el = ics[i].el;
                drv = level === 0.5 ? { node: ics[i].outs.get(ob).node, g: el.gH, vs: el.vcc / 2, ic: i, ob } : { node: ics[i].outs.get(ob).node, g: level ? el.gH : el.gL, vs: level ? el.vH : el.vL, ic: i, ob };
            }
            const swIdx = how[0] === 's' ? +how.slice(1) : -1;
            const v = new Float64Array(n).fill(drv ? drv.vs : vdd / 2), cur = new Float64Array(parts.length);
            const V = (node) => (ix.has(node) ? v[ix.get(node)] : floating(node) ? null : f.nodeFixed[node]);
            for (let it = 0; it < 300; it++) {
                const J = Array.from({ length: n }, () => new Float64Array(n + 1));     // 右端の列 = 接点に流れ込む電流
                for (let k = 0; k < n; k++) J[k][k] -= 1e-9;
                if (drv) { const a = ix.get(drv.node); J[a][n] += drv.g * (drv.vs - v[a]); J[a][a] -= drv.g; }
                parts.forEach((p, k) => {
                    const t = f.partType[p], A = f.partA[p], Bn = f.partB[p], va = V(A), vb = V(Bn);
                    cur[k] = 0;
                    if (va === null || vb === null) return;
                    let I, g;
                    if (t === TYPE.DIODE) {
                        const x = (va - vb) / f.partP1[p], is = f.partP0[p];
                        if (x > XM) { const e = is * Math.exp(XM); I = e * (1 + x - XM); g = e / f.partP1[p]; } else { const e = is * Math.exp(x); I = e - is; g = e / f.partP1[p]; }
                    } else {
                        if (t === TYPE.SWITCH && f.partG[p] !== swIdx) return;
                        g = 1 / f.partP0[p]; I = (va - vb) * g;
                    }
                    cur[k] = I;
                    const a = ix.get(A), b = ix.get(Bn);
                    if (a !== undefined) { J[a][n] -= I; J[a][a] -= g; if (b !== undefined) J[a][b] += g; }
                    if (b !== undefined) { J[b][n] += I; J[b][b] -= g; if (a !== undefined) J[b][a] += g; }
                });
                // J · dv = −（流れ込む電流）を、掃き出しで解く
                for (let c = 0; c < n; c++) {
                    let piv = c;
                    for (let r = c + 1; r < n; r++) if (Math.abs(J[r][c]) > Math.abs(J[piv][c])) piv = r;
                    [J[c], J[piv]] = [J[piv], J[c]];
                    const d = J[c][c] || -1e-12;
                    for (let r = 0; r < n; r++) if (r !== c && J[r][c] !== 0) { const m = J[r][c] / d; for (let k = c; k <= n; k++) J[r][k] -= m * J[c][k]; }
                }
                let mx = 0;
                for (let k = 0; k < n; k++) { const d = Math.max(-0.5, Math.min(0.5, -J[k][n] / (J[k][k] || -1e-12))); v[k] += d; mx = Math.max(mx, Math.abs(d)); }
                if (mx < 1e-7) break;
            }
            const res = { v: new Map(nodes.map((x, i) => [x, v[i]])), parts: parts.map((p, k) => [p, cur[k]]), drv, iDrv: drv ? drv.g * (drv.vs - v[ix.get(drv.node)]) : 0 };
            memo.set(key, res);
            return res;
        }
        // 時定数 [ns]。IC の出力は、出力抵抗（+ 間の抵抗）× 容量 + なまり
        const seriesR = (a, b) => { if (a === b) return 0; for (let p = 0; p < f.EP; p++) if (f.partType[p] === TYPE.RESISTOR && ((f.partA[p] === a && f.partB[p] === b) || (f.partA[p] === b && f.partB[p] === a))) return f.partP0[p]; return 0; };
        const tauMemo = new Map();
        function tau(root, how, level, node) {
            const key = `${how}|${level}|${node}`;
            if (tauMemo.has(key)) return tauMemo.get(key);
            let t = 1;
            if (how[0] === 'd') { const [i, ob] = how.slice(1).split('.').map(Number), el = ics[i].el; t = (1 / (level ? el.gH : el.gL) + seriesR(ics[i].outs.get(ob).node, node)) * f.nodeC[node] + el.slew / 2.2; }
            else if (how === 'p') t = nets.get(root).pullR * f.nodeC[node];
            else if (how[0] === 's') { const sp = (netParts.get(root) ?? []).find(p => f.partType[p] === TYPE.SWITCH && f.partG[p] === +how.slice(1)); t = (sp !== undefined ? f.partP0[sp] : 0.1) * f.nodeC[node]; }
            t = Math.max(t, 0.05);
            tauMemo.set(key, t);
            return t;
        }
        const bitOf = (d, p, q) => {
            if (d === 'c0') return 0;
            if (d === 'c1' || d === 'f') return 1;
            if (d === 'C') return 0.5;
            if (d[0] === '!') return 1 - bitOf(d.slice(1), p, q);
            if (d[0] === 'k') return (swNow() >> +d.slice(1)) & 1;
            if (d[0] === 'z') { const b = +d.slice(1); return b >= M.DB ? (p.dout >> (b - M.DB)) & 1 : (p.addr >> b) & 1; }
            const [i, ob] = d.slice(1).split('.').map(Number);
            if (d[0] === 'v' && ics[i].kind === 13) return (curSt?.[ics[i].X + 2] ?? 1) & 1;       // リセットの部品の出力
            if (d[0] === 'v' && ics[i].kind === 9) return (p.din >> ob) & 1;                       // CF カードが出したデータ = CPU が取り込んだ値
            if (d[0] === 'v') return ics[i].kind === 6 ? ((curSt?.[ics[i].X + 5] ?? 0x3ff) >> ob) & 1 : ((curSt?.[ics[i].X] ?? 0x100) >> 8) & 1;      // 装置の出力は、今の値で代える
            if (d[0] === 'o') return (curSt?.[ics[i].X + 1] ?? 0) & 1;
            return d[0] === 'm' ? (p.din >> ob) & 1 : ((q.get(i) ?? 0) >> ob) & 1;
        };
        let curSt = null, swNow = () => 0;
        const patVal = (pat, p, q) => pat.reduce((v, d, k) => v | (bitOf(d, p, q) >= 0.75 ? 1 << k : 0), 0);
        const latches = ics.filter(ic => ic.kind === 1 && ic.variant !== 2);
        let prevV = null;

        // t = 表示する時刻 [ns]、ring = GPU の記録、st = 基板 0 の状態、halves = ring[2] に当たる半周期の通し番号、span = 前の表示からの時間 [ns]
        function view(t, ring, st, halves, span) {
            curSt = st;
            const cnt = ring[0], pk = [];
            for (let k = Math.max(0, cnt - RING); k < cnt; k++) {
                const o = 16 + 4 * (k & (RING - 1)), w = ring[o + 1];
                if (M.sym) pk.push({ T: (halves + ((ring[o] - ring[2]) | 0)) * half, ty: w & 15, len: (w >> 4) & 255, idx: w >>> 12, addr: ring[o + 2] & 0xfffff, dout: (ring[o + 3] >> 8) & 255, din: ring[o + 2] >>> 24, aux: ring[o + 3] & 255 });
                else pk.push({ T: (halves + ((ring[o] - ring[2]) | 0)) * half, ty: w & 15, len: (w >> 4) & 255, idx: w >>> 12, addr: ring[o + 2] & 0xffff, dout: (ring[o + 2] >> 16) & 255, din: ring[o + 2] >>> 24, aux: ring[o + 3] });
            }
            pk.sort((a, b) => a.T - b.T);
            // ラッチの値を、記録の新しい順にさかのぼって、バスサイクルごとの「前の値」と「後の値」にする
            const q = new Map(latches.map(ic => [ic.i, st[ic.X]]));
            for (let k = pk.length - 1; k >= 0; k--) {
                const p = pk[k];
                p.qAfter = new Map(q);
                if (p.ty <= 5) for (const a of B.actsOf(p.idx)) if (a.kind === 'latch') q.set(a.ic, p.aux);
                p.qBefore = new Map(q);
            }
            // 使うのは、表示する時刻までの直近 6 個。先頭はバスサイクル（種類 0〜4）にする: 全部の線の「始めの状態」をそこから取る
            const past = pk.filter(p => p.T <= t);
            let use = past.slice(-6);
            if (!use.length || use[0].ty > 5) {
                const head = past.slice(0, Math.max(0, past.length - 6)).reverse().find(p => p.ty <= 5);
                use = [head ?? { T: -Infinity, ty: 0, idx: 0, addr: 0, dout: 0, din: 0xff, qBefore: use[0]?.qBefore ?? q, qAfter: use[0]?.qBefore ?? q, none: true }, ...use];
            }
            const ch = new Map(), bud = { n: 1 };
            const push = (root, e) => { if (!ch.has(root)) ch.set(root, []); ch.get(root).push(e); };
            use.forEach((p, k) => {
                if (p.ty === 9 && M.sym) {      // リセット中（8088）: AD は離す、A8〜A19 は 0、制御線は休みの値
                    for (const [ob, o] of z.outs) if (ob >= 8) push(o.net, { t: p.T + z.tpd, how: `d${z.i}.${ob}`, lv: ob < 20 ? 0 : I88_IDLE[ob - 20] });
                    return;
                }
                if (p.ty === 9) {      // リセット中: 制御線は High、アドレスは 0
                    for (const [ob, o] of z.outs) if (ob < 16 || ob >= 24) push(o.net, { t: p.T + z.tpd, how: `d${z.i}.${ob}`, lv: ob < 16 ? 0 : 1 });
                    return;
                }
                if (p.ty > 5) return;
                const r = B.respView(p.idx, bud);
                for (const [root, w] of r.waves) for (const [tr, d, how] of w) {
                    if (tr === -Infinity && k > 0) continue;
                    if (p.none && tr !== -Infinity) continue;
                    if (how === 'X' || d === 'X') continue;
                    push(root, { t: p.T + tr, how, lv: how === 'C' ? 0.5 : bitOf(d, p, p.qBefore) });
                }
                if (!p.none) for (const a of r.acts) if (a.kind === 'latch') for (const [ob, o] of ics[a.ic].outs) push(o.net, { t: p.T + a.tOut + o.rc, how: `d${a.ic}.${ob}`, lv: ((p.qAfter.get(a.ic) ?? 0) >> ob) & 1 });
            });
            // クロック: 半周期ごとに反転（サイクルの始まり = 立ち上がり）
            const kc = Math.floor(t / half), oo = [...M.osc.outs][0];
            if (oo) { ch.set(M.clkNet.root, []); for (let j = 2; j >= 0; j--) push(M.clkNet.root, { t: j === 2 ? -Infinity : (kc - j) * half + M.osc.tpd, how: `d${M.osc.i}.${oo[0]}`, lv: (((kc - j) & 1) ? 0 : 1) ^ (M.sym ? 1 : 0) }); }       // 8088 は、サイクルの始まり = 立ち下がり
            const vNode = new Float32Array(f.N), partAcc = new Float32Array(f.EP);
            for (let n = 0; n < f.N; n++) if (!floating(n)) vNode[n] = f.nodeFixed[n];
            const src = new Float64Array(ics.length), snk = new Float64Array(ics.length);
            for (const [root, nodes] of netNodes) {
                // IC の出力は、しきい値を横切る時刻（= 論理の切り替わり）より ln 2 × τ だけ前から動き始める。その始まりが来たものから使う
                const all = (ch.get(root) ?? []).sort((a, b) => a.t - b.t);
                const list = all.filter(e => (e.how[0] === 'd' ? e.t - Math.LN2 * tau(root, e.how, e.lv, nodes[0]) : e.t) <= t);
                let fin = null;
                for (const node of nodes) {
                    let v = prevV ? prevV[node] : 0, tg = null, ta = 1, tc = 0;
                    for (const e of list) {
                        const target = e.how === 'f' ? null : e.how === 'C' ? vdd / 2 : dc(root, e.how, e.lv).v.get(node);
                        const te = e.how[0] === 'd' ? e.t - Math.LN2 * tau(root, e.how, e.lv, node) : e.t;
                        if (te > t) continue;
                        if (e.t === -Infinity) { if (target !== null) v = target; tg = target; tc = -Infinity; continue; }
                        if (tg !== null && te > tc) v = tg + (v - tg) * Math.exp(-(te - tc) / ta);
                        tg = target; ta = target === null ? 1 : tau(root, e.how === 'C' ? 'p' : e.how, e.lv, node); tc = Math.max(te, tc);
                    }
                    if (tg !== null && t > tc) v = tg + (v - tg) * Math.exp(-(t - tc) / ta);
                    vNode[node] = v;
                }
                if (list.length) fin = list[list.length - 1];
                if (!fin || fin.how === 'f' || fin.how === 'C' || span <= 0) continue;
                const sol = dc(root, fin.how, fin.lv);
                for (const [p, I] of sol.parts) partAcc[p] += I * span;
                if (sol.drv) {
                    let dq = 0;
                    if (prevV) for (const node of nodes) dq += f.nodeC[node] * (vNode[node] - prevV[node]);
                    const out = sol.iDrv * span + dq, part = pinPart.get(`${sol.drv.ic}.${sol.drv.ob}`);       // 足から配線へ出た電荷 [pC]
                    if (part !== undefined && part !== NONE) partAcc[part] -= out;
                    if (out > 0) src[sol.drv.ic] += out; else snk[sol.drv.ic] -= out;
                }
            }
            if (span > 0) for (const ic of ics) {
                if (ic.el.vccPart >= 0 && ic.el.vccPart !== NONE) partAcc[ic.el.vccPart] += src[ic.i] + ic.el.icc * span;
                if (ic.el.gndPart >= 0 && ic.el.gndPart !== NONE) partAcc[ic.el.gndPart] -= snk[ic.i] + ic.el.icc * span;
            }
            prevV = vNode;
            return { vNode, partAcc, packets: use };
        }
        // 論理の 0 / 1 が電圧として届いているか（直流）: IC が出したときの、入力の足の電圧を、しきい値 ± ヒステリシスと比べる
        const levelWarnings = [];
        for (const n of nets.values()) for (const d of n.drivers) for (const level of [0, 1]) {
            const sol = dc(n.root, `d${d.ic}.${d.ob}`, level);
            for (const c of n.cons) {
                const ic = ics[c.ic]; let node = NONE;
                if (ic.pseudo) continue;
                const nm = (i) => B.icNames?.[i] ?? `IC${i}`;
                for (let p = 0; p < def[8 * c.ic + 1]; p++) { const o = def[8 * c.ic] + 4 * p, role = def[o + 1], bit = def[o + 2]; if ((role === 0 && bit === c.ib) || (role === 4 && (bit >> 8) === c.ib)) node = def[o]; }
                const v = sol.v.get(node), vth = defF[ic.par + 2], hy = defF[ic.par + 3];
                if (v === undefined) continue;
                if (level ? v < vth + hy : v > vth - hy) levelWarnings.push(`${nm(d.ic)} の出力 ${d.ob} が ${level ? 'High' : 'Low'} を出しても、${nm(c.ic)} の入力 ${c.ib} は ${v.toFixed(2)} V（しきい値 ${vth} ± ${hy} V）`);
            }
        }
        return { view, dc, levelWarnings, reset: () => { prevV = null; }, setSw: (fn) => { swNow = fn; } };
    }

    async function compile(device, code, label) {
        const mod = device.createShaderModule({ code, label });
        const info = await mod.getCompilationInfo();
        const err = info.messages.filter(m => m.type === 'error');
        if (err.length) throw new Error(`${label}: ` + err.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join(' / '));
        return mod;
    }

    async function createProc(device, f, opt = {}) {
        if (f.partType.some(t => t >= 6)) throw new Error('createProc: コンデンサ・電圧源・オペアンプのある回路は未対応です');
        const tm0 = performance.now();
        const B = build(f, opt), M = B.M;
        const tm1 = performance.now();
        B.icNames = opt.icNames;
        const copies = opt.copies ?? 1, WG = opt.wg ?? (copies > 128 ? 64 : 1), STATE = f.ic.stateLen, HOT = f.ic.hotLen ?? STATE, chunk = opt.chunk ?? 65536;
        const fbits = (x) => new Uint32Array(new Float32Array([x]).buffer)[0], ffrom = (u) => new Float32Array(new Uint32Array([u]).buffer)[0];
        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST;
        const buf = (data, usage) => {
            const b = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage, mappedAtCreation: true });
            new data.constructor(b.getMappedRange(0, data.byteLength)).set(data);
            b.unmap();
            return b;
        };
        const ctl = new Uint32Array(4), ringLen = 16 + 4 * RING;
        // 始めの状態。opt.init = { ic } があれば、刻みの版（sim/engine.js）の IC の状態から引き継ぐ（Z80 が命令の読み出しを始めた所で渡すこと）
        const state0 = new Uint32Array(STATE * copies);
        if (opt.init?.ic?.length === STATE && !M.sym) {
            const s0 = opt.init.ic, one = new Uint32Array(STATE), Z = M.z.X;
            f.ic.ext.forEach((e, i) => {
                if (e.kind === 3 || e.kind === 6 || e.kind === 7) one.set(s0.subarray(e.off, e.off + e.len), e.off);       // RAM の中身、装置の状態
                if (e.kind === 1) one[e.off] = s0[e.off] & 0xff;                           // ラッチ
                if (e.kind === 4 && i !== M.osc.i) {                                       // CPU のクロック以外の発振器: 次に反転するまでの時間を、半周期の数にする
                    one[e.off] = Math.max(1, Math.round((M.ics[i].half - ffrom(s0[e.off])) / M.half));
                    one[e.off + 1] = (s0[e.off + 1] & 1) | 0x40000000;
                }
            });
            for (let k = 0; k < 8; k++) one[Z + k] = s0[Z + k] & 0xff;
            one[Z + 8] = s0[Z + 11] === 6 ? s0[Z + 8] : s0[Z + 23];                        // PC = 読み始めた命令の番地（刻みの版の PC は、もう次を指している）。リセット明け / 引き継いだ直後（6）は、まだ読み始めていないので PC そのまま
            one[Z + 19] = s0[Z + 19]; one[Z + 22] = s0[Z + 22]; one[Z + 23] = s0[Z + 23];
            one.set(s0.subarray(Z + 24, Z + 98), Z + 24);            // 実行の記録、SP IX IY、裏レジスタ、I R、割り込みの状態
            one[Z + 95] &= 0xf; one[Z + 96] = 0; one[Z + 97] = 0; one[Z + 98] = 1;
            for (let c = 0; c < copies; c++) state0.set(one, c * STATE);
        } else if (f.ic.applyInit) for (let c = 0; c < copies; c++) f.ic.applyInit(state0, c * STATE);
        // opt.poke(基板の状態, 基板の番号): 始めの状態に手を入れる（確認用。RAM にプログラムを置く、PC を変える、など）
        if (opt.poke) for (let c = 0; c < copies; c++) opt.poke(state0.subarray(c * STATE, (c + 1) * STATE), c);
        const tabBuf = buf(B.tab, S), defBuf = buf(M.def, S), stateBuf = buf(state0, S | SRC | DST);
        const ctlBuf = buf(ctl, S | DST), ringBuf = buf(new Uint32Array(ringLen), S | SRC | DST);
        const source = (opt.patch ?? ((x) => x))(wgslProc(B, { WG, copies, STATE }));      // opt.patch: シェーダーに手を入れる関数（速さや組み立て時間を測り分けるときに使う）
        const layout = device.createBindGroupLayout({ entries: [0, 0, 1, 0, 1].map((t, i) => ({ binding: i, visibility: GPUShaderStage.COMPUTE, buffer: { type: t ? 'storage' : 'read-only-storage' } })) });
        const group = device.createBindGroup({ layout, entries: [tabBuf, defBuf, stateBuf, ctlBuf, ringBuf].map((b, i) => ({ binding: i, resource: { buffer: b } })) });
        const pipeline = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module: await compile(device, source, 'proc'), entryPoint: 'main' } });
        const tm2 = performance.now();
        const groups = Math.ceil(copies / WG);
        let halves = 0;         // ここまで進めと言った時刻（半周期の数）

        // 半周期 n 個ぶん進める。長いときは chunk 個ずつのディスパッチに分ける（1 回が長すぎると、画面の描画を待たせる）
        // read = true なら状態を読み戻す。all = true なら全部の基板の状態を返す。ふつうは基板 0 の、毎コマ見る所（HOT 語。SD カードの中身の手前）だけ。full = true なら基板 0 の全部
        // 基板 0 の FIFO（FT245RL）: 送信の輪にたまったバイトを読み出して fifo[k].out に足し、fifo[k].send(…) で頼まれたバイトを受信の輪へ入れる
        const fifos = M.devs.filter(ic => ic.kind === 6).map(ic => DEV.ftNew(ic.X, opt.icNames?.[ic.i] ?? `IC${ic.i}`));
        const writeState = (off, data) => device.queue.writeBuffer(stateBuf, off * 4, data);
        const serveFifos = (st) => { for (const d of fifos) DEV.ftServe(d, st, writeState); };
        async function run(n, { read = false, all = false, full = false } = {}) {
            const t0 = performance.now();
            const count = Math.max(1, Math.ceil(n / chunk)), each = Math.ceil(n / count);
            const enc = device.createCommandEncoder();
            if (n > 0) {
                ctl[0] = each;
                device.queue.writeBuffer(ctlBuf, 0, ctl);
                const pass = enc.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, group);
                for (let k = 0; k < count; k++) pass.dispatchWorkgroups(groups);
                pass.end();
                halves += count * each;
            }
            const out = { halves: n > 0 ? count * each : 0, simNs: halves * M.half };
            if (!read) { device.queue.submit([enc.finish()]); await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - t0; return out; }
            const stBytes = (all ? copies * STATE : full ? STATE : HOT) * 4;
            const rb = device.createBuffer({ size: ringLen * 4 + stBytes, usage: DST | GPUBufferUsage.MAP_READ });
            enc.copyBufferToBuffer(ringBuf, 0, rb, 0, ringLen * 4);
            enc.copyBufferToBuffer(stateBuf, 0, rb, ringLen * 4, stBytes);
            device.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ);
            const a = new Uint32Array(rb.getMappedRange().slice(0));
            rb.unmap(); rb.destroy();
            out.ring = a.subarray(0, ringLen);
            out.icState = a.subarray(ringLen);
            out.fault = faultOf(out.ring);
            out.fight = fightOf(out.ring);
            if (fifos.length) serveFifos(out.icState);
            out.ms = performance.now() - t0;
            return out;
        }
        // 障害の記録を、人が読める形にする（何が起きたか、いつ、どのサイクルで、どの線が何によって決まっていたか）
        const icName = (i) => opt.icNames?.[i] ?? `IC${i}`, netName = (root) => opt.names?.[root] ?? `ネット ${root}`;
        const describe = (d) => {
            if (d === 'c0' || d === 'c1') return d[1];
            if (d === 'X') return '不定';
            if (d === 'C') return 'ぶつかり';
            if (d === 'f') return '浮いている';
            if (d[0] === '!') return describe(d.slice(1)) + ' の反転';
            if (d[0] === 'k') return `スイッチ ${d.slice(1)}`;
            if (d[0] === 'z') { const b = +d.slice(1); return b >= M.DB ? `${icName(M.z.i)}の D${b - M.DB}` : `${icName(M.z.i)}の A${b}`; }
            const [i, ob] = d.slice(1).split('.');
            return `${icName(+i)}の${d[0] === 'm' ? 'データ' : '出力'} ${ob}`;
        };
        const describePat = (pat) => {
            const m = pat.map(d => /^[mq](\d+)\./.exec(d)?.[1]);
            if (m[0] !== undefined && m.every(x => x === m[0])) return `${icName(+m[0])}の${pat[0][0] === 'm' ? 'データ' : '出力'}`;
            if (pat.every(d => d[0] === 'z' && +d.slice(1) >= M.DB)) return `${icName(M.z.i)}が出したデータ`;
            if (pat.every(d => d === 'c1')) return 'どの IC も出していない（プルアップ、または浮いている）';
            return pat.map(describe).join('、');
        };
        function faultOf(ring) {
            if (!ring[4]) return null;
            const idx = ring[6], ty = idx >> M.K, key = idx & ((1 << M.K) - 1), r = B.respAt(idx);
            const kinds = Object.keys(FAULT).filter(b => ring[4] & b).map(b => FAULT[b]);
            const detail = [];
            if (r.sample) {
                detail.push(`取り込むのは、サイクルの始めから ${r.sample.t.toFixed(1)} ns。そのとき見えるもの: ${describePat(r.sample.pat)}`);
                if (Number.isFinite(r.sample.slack)) detail.push(`データが決まったのは ${(r.sample.t - r.sample.slack).toFixed(1)} ns（余裕 ${r.sample.slack.toFixed(1)} ns、要るのは ${M.setupNs} ns）`);
            }
            for (const a of r.acts) detail.push(`${icName(a.ic)}に書く: ${describePat(a.pat)}（${a.t0.toFixed(1)}〜${a.t1.toFixed(1)} ns）`);
            // このサイクルの間に動いた線の時刻表（サイクルの始めからの ns: 値 / 決めているもの）
            const timeline = {};
            for (const [root, w] of r.waves) if (w.length > 1) timeline[netName(root)] = w.map(([t, d, how]) => `${Number.isFinite(t) ? t.toFixed(1) : '始め'}: ${describe(d)}${how[0] === 'd' ? '' : how === 'f' ? '（浮き）' : how === 'p' ? '（プル）' : how[0] === 's' ? '（スイッチ）' : ''}`);
            return { kinds, halves: ring[5], ns: ring[5] * M.half, cycle: M.CYC[ty].name, addr: M.sym ? ring[7] : ring[7] & 0xffff, data: M.sym ? ring[9] : (ring[7] >> 16) & 0xff, board: ring[8],
                key: M.keySrc.map((k, j) => `${B.report.keys[j]} = ${(key >> j) & 1}`), detail, timeline,
                sample: r.sample ? { pattern: r.sample.pat, slackNs: Number.isFinite(r.sample.slack) ? +r.sample.slack.toFixed(2) : null } : null, actions: r.acts };
        }
        // 出力のぶつかりの記録（止めない注意）: 回数と、最後の 1 回の中身（どのサイクルの、どの線で、どの IC の出力どうしが、いつからいつまで）
        function fightOf(ring) {
            if (!M.sym || !ring[10]) return null;
            const idx = ring[12], r = B.respAt(idx);
            return { count: ring[10], halves: ring[11], cycle: M.CYC[idx >> M.K].name, addr: ring[13],
                nets: (r.fights ?? []).map(x => ({ net: netName(x.net), drivers: (x.who ?? []).map(w => icName(+w.split('.')[0])), fromNs: +x.from.toFixed(1), toNs: +x.to.toFixed(1) })) };
        }
        function setInput(index, on) {
            if (on) ctl[1] |= 1 << index; else ctl[1] &= ~(1 << index);
            device.queue.writeBuffer(ctlBuf, 0, ctl);
        }
        // ---- 画面（index.html）から、ほかのエンジンと同じ形で使うための口
        // advance(ns): 回路内の時間を ns だけ進め、その時刻の電圧と、その間に流れた電荷を返す。GPU は半周期単位で少し先まで進んでいる
        const V = makeView(B, f);
        V.setSw(() => ctl[1]);
        // 準備にかかった時間 [ms]: 表を作る、シェーダーを組み立てる、画面用の電圧の式を用意する
        B.report.prepMs = { table: Math.round(tm1 - tm0), shader: Math.round(tm2 - tm1), view: Math.round(performance.now() - tm2) };
        B.report.levels = V.levelWarnings;
        B.report.setupNs = M.setupNs;
        let tNow = 0, lastState = null;
        async function advance(ns) {
            tNow += ns;
            const need = Math.max(0, Math.ceil(tNow / M.half) - halves);
            const out = await run(need, { read: true });
            lastState = out.icState;
            const w = V.view(tNow, out.ring, out.icState, halves, ns);
            return { ticks: out.halves, ms: out.ms, ns, vNode: w.vNode, partAcc: w.partAcc, packets: w.packets, fault: out.fault, fight: out.fight, icState: out.icState, tNs: tNow };
        }
        // 刻みの版へ引き継ぐための状態。基板 0 が命令の区切りにいる時刻の、IC の状態（刻みの版の並び）と配線の電圧を返す
        //   Z80 は「リセットが明けた直後」の形（次のクロックの立ち上がりから PC の命令を読む）、発振器は立ち上がる直前、
        //   各 IC の入出力の段は「最初の刻み」の扱い（入力は電圧から、出力は中身から決め直す）。中身は印を付けて消させない
        async function handoff() {
            if (M.sym) throw new Error('8088 の基板は、まだ高速版から精密版へ状態を引き継げません');
            const out = await run(0, { read: true, full: true });
            const ic = out.icState.slice(0, STATE), Z = M.z.X, def = f.ic.def;
            const tB = (halves + ((ic[Z + 12] - ic[Z + 13]) | 0)) * M.half;      // 命令の区切りの時刻（言われた時刻より少し先）
            const w = V.view(tB - 0.01, out.ring, ic, halves, 0);
            let addr = 0;
            f.ic.ext.forEach((e, i) => {
                ic[def[8 * i + 3]] = 0;                                                    // 入出力の段は最初から
                if (e.kind === 1) ic[e.off] = (ic[e.off] & 0xff) | 0x80000000;
                if (e.kind === 4 && i === M.osc.i) { ic[e.off] = def[def[8 * i + 4] + 21]; ic[e.off + 1] = 0x80000000; }     // 位相 = 半周期ちょうど（次の刻みで立ち上がる）
                else if (e.kind === 4) {                                                   // ほかの発振器: 前の反転からの時間 [ns] に直す
                    const rem = (ic[e.off] - ic[Z + 12]) | 0;
                    ic[e.off] = fbits(Math.max(0, M.ics[i].half - rem * M.half)); ic[e.off + 1] = (ic[e.off + 1] & 1) | 0x80000000;
                }
                if (e.kind === 5) {
                    for (let p = 0; p < def[8 * i + 1]; p++) {
                        const o = def[8 * i] + 4 * p, role = def[o + 1], b = def[o + 2] & 0xff, n = def[o];
                        if ((role === 1 || role === 4) && b < 16 && n !== 0xffffffff && w.vNode[n] > 2.5) addr |= 1 << b;
                    }
                }
            });
            for (const [k, v] of [[9, 0x57415246], [10, 0], [11, 6], [12, 0], [13, 0], [14, addr], [15, 0], [16, 0], [17, 0], [18, 0], [20, 0], [21, 1], [96, 0], [97, 0], [98, 1]]) ic[Z + k] = v;
            return { ic, vNode: w.vNode, tNs: tB, halted: !!ic[Z + 19], fault: out.fault };
        }
        // 命令の記録（Z80 の状態の 24〜87 番。画面の実行ログ用）を残すか。始めは残す。命令の数（22 番）は、止めていても数える
        const setLog = (on) => { ctl[2] = on ? 0 : 1; device.queue.writeBuffer(ctlBuf, 0, ctl); };
        const setAllInputs = (fn) => { let b = 0; for (let i = 0; i < Math.min(32, f.inputs); i++) if (fn(i)) b |= 1 << i; ctl[1] = b >>> 0; device.queue.writeBuffer(ctlBuf, 0, ctl); };
        const buffers = [tabBuf, defBuf, stateBuf, ctlBuf, ringBuf];
        return { kind: 'proc', copies, coarse: true, dt: M.half, N: f.N, EP: f.EP, advance, setAllInputs, voltage: (out, n) => out.vNode[n],
            readIcState: async (full = false) => (full ? (await run(0, { read: true, full: true })).icState : lastState), handoff, fifos,
            writeIcState: writeState, get tNs() { return tNow; }, halfNs: M.half, K: M.K, report: B.report, source, model: B, icExt: f.ic.ext, CYC: M.CYC, RING, cpu: M.cpu,
            vramBytes: buffers.reduce((s, b) => s + b.size, 0), get simNs() { return halves * M.half; }, get halves() { return halves; },
            run, setInput, setLog, destroy: () => buffers.forEach(b => b.destroy()) };
    }

    global.SimProc = { createProc, build, analyze, simulate, CYC: CYC_Z80, CYC_I88, FAULT };
    if (global.SimEngine) global.SimEngine.createProc = createProc;
})(typeof window !== 'undefined' ? window : globalThis);

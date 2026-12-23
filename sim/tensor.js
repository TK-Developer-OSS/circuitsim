// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// 全要素を 1 つの表の行にして、1 刻み後の状態を一度に並列で出す版（SimEngine.createTensor）。
//
// 考え方（依頼者の指定、2026-12-21「全要素を並列行列計算したらいいだけ」「位相のズレが伝搬遅延の再現に寄るとなお良い」）:
//   - 接点、部品（抵抗・スイッチ・LED）、IC の足、電源の足、IC の中身を、どれも「行」1 つにする。1 スレッド = 1 行。
//   - どの行も、ほかの行の「1 刻み前に公開された値」だけを読んで、自分の次の値を出す。行どうしに順番は無い。
//   - 行を 1 つ通るたびに 1 刻み遅れる（位相がずれる）。接点 → 足 → IC の中身 → 待ち → 足 → 接点 で 5 刻み。
//     このずれは消さずに、IC の伝搬遅延の一部として数える: 足は「入力が変わった刻み」を一緒に公開し、
//     待ちの行は「その刻み + 伝搬遅延」の刻みに出力が切り替わるよう予約する。途中で何刻みかかっても、切り替わる刻みは同じ。
//   - 刻みは 1 つのワークグループの中で回す。公開する値は共有メモリに 2 面（読む面と書く面）持ち、
//     全行がそろうのを待つ区切り（workgroupBarrier）は 1 刻みに 1 回。1 回のディスパッチで何万刻みも進む。
//   - 1 刻みの時間は「いちばん重い行」で決まる。この GPU（RTX 3060 Ti）で測った相場:
//       共有メモリの読み 1 語（32 ビット） 約 9.5 ns、分かれ道（if） 1 個 約 25 ns、区切りとループの土台 約 50 ns、演算は安い。
//     だから (1) 1 行が 1 刻みに読む語数を少なくする（多いものは、まとめる行を挟んで段に分ける。挟んだ分は位相のずれになる）、
//     (2) 分かれ道は行の組だけにして、組の中は係数と旗と書き先で種類を表す（要らない結果は「捨て場」へ書く）、
//     (3) 行は組ごとに並べる（32 スレッドの束に違う組が混ざると、束は両方の式を通る）。
//
// 行の種類と式:
//   0 接点: つながる行が公開した (g, s) を KC 個まで足して、 v' = (C·v + dt·Σs) / (C + dt·Σg)   （s = g × 相手の電圧）
//           どの更新も「前の値どうしの重みつき平均」なので、強い部品（1 Ω のスイッチ）でも発散しない
//   1 抵抗・スイッチ・LED: 両端の接点へ (g, g × 反対側の電圧)。LED は 1 刻み前の電圧のまわりで直線に直す
//   2 足（電気の側）: 接点の電圧をしきい値で 0 / 1 にして公開。待ちの行が公開した値へなまらせて、接点へ (g, s) を、電流の行へ電流を公開
//   3 電源の足: IC が使う電流を、電源と GND の接点へ
//   4 IC の中身（表）: 足が公開した入力のビットを集めて、表を引き、出したい値を公開。電源の基準電圧も公開
//   5 足し算の行: つながる部品の多い接点の (g, s) を KC 個まとめる（1 段につき 1 刻み遅れる）
//   6 束ねる行: 入力の多い IC の、入力のビットを KB 本まとめる（1 段につき 1 刻み遅れる）
//   7 足（待ちの側）: IC が出したい値を、伝搬遅延だけ待って切り替える
//   8 電流の行: IC の足の電流を KQ 本ずつ足して、電源の足へ届ける
//   10 重い IC の中身（ラッチ、ROM、RAM、発振器、Z80、大きな表）: 入力のビットが変わった刻みだけ、精密版と同じ関数（engine.js）を呼ぶ。
//      状態と ROM / RAM の中身は VRAM に置いたまま読み書きする。発振器は毎刻み動くので、行の中の式で持つ
//   式は精密版（engine.js の足の段）と同じ。
//
// まだ無いもの: NMOS、配線素子（伝送線路）、1024 行を超える回路（ワークグループを分ける）。
// 装置（FT245RL、SD カード、CF カード、電源投入リセット）と 8088 は、毎刻み関数を呼ぶ形で載せてある（遅い。確かめていない）。
(function (global) {
    'use strict';
    const NONE = 0xffffffff, DIODE_XMAX = 50;
    const LAG_TICKS = 4;        // 接点 → 足 → 中身 → 待ち → 足 → 接点 のうち、精密版より多くかかる刻みの数
    // 行の旗
    const F_IN = 1, F_OUT = 2, F_LOAD = 4, F_CNT = 8, F_SUPV = 32, F_LED = 64, F_SW = 128, F_FIXED = 256, F_PART = 512, F_IC = 2048, F_OSC = 4096, F_TIME = 8192, F_HEAVY = 16384;
    // 行の種類 → 組。0 足の電気 / 1 足の待ち・電流 / 2 IC・束ねる / 3 接点・足し算 / 4 部品・電源の足 / 5 重い IC
    const GROUP = { 2: 0, 7: 1, 8: 1, 4: 2, 6: 2, 0: 3, 5: 3, 1: 4, 3: 4, 10: 5 }, NGROUP = 6;

    // 重い IC の中身の呼び方（engine.js の IC の段と同じ）
    const HEAVY_CALL = {
        0: 'res.x = icDef[lutStart + inb];', 1: 'res = icLatch(X, lutStart, inb, first);', 2: 'res = icRom(lutStart, mask, inb);', 3: 'res = icRam(X, mask, inb);',
        5: 'res = icZ80(X, lutStart, inb, first);', 6: 'res = icFifo(X, inb, first);', 7: 'res = icSd(X, lutStart, inb);', 8: 'res = icXcv(inb);',
        9: 'res = icCf(X, lutStart, inb, first, DT);', 10: 'res = icBusm(X, lutStart, inb, first);', 11: 'res = icI88(X, lutStart, inb, first);',
        12: 'res = icRamL(X, inb);', 13: 'res = icPor(X, inb, prm, first, DT, icDef[lutStart]);',
    };
    const TIME_KINDS = [6, 7, 9, 10, 11, 13];     // 入力が変わらなくても毎刻み進むもの（中に時間を持つ装置。8088 は確かめていないので毎刻み）

    const rep = (n, fn) => Array.from({ length: n }, (_, j) => fn(j)).join(' ');

    // 1 刻みの式。r の面（1 刻み前に公開された値）を読んで、w の面へ公開する。
    // 組の中には分かれ道を作らない（bool の & と | は両方を計算する）
    const wgslTick = (o, r, w) => /* wgsl */ `
                if (grp < 2u) {
                if (grp == 0u) {
                    let V1 = shV${r}[iV1];
                    let rr = shR${r}[iI]; let refV = rr.x; let refG = rr.y;
                    let dd = shD${r}[iD];
                    // ---- 足（電気の側）
                    let vr = V1 - refG;
                    let inS0 = inS;
                    inS = select(inS, u32(vr > c2.z), t == 0u);
                    inS = select(inS, 1u, vr > thHi);
                    inS = select(inS, 0u, vr < thLo);
                    inT = select(inT, t, (inS != inS0) | (t == 0u));       // 入力が変わった刻み（IC の中身と待ちの行へ渡す）
                    // 待ちの行が公開した (値, 出すか << 1, 始まったか << 2, 切り替える刻み << 3)。その刻みが来たら取り込む
                    curD = select(curD, dd & 7u, ((t - (dd >> 3u)) & 0x1fffffffu) < 0x10000000u);
                    let k = clamp((refV - refG - c5.x) / c5.y, 0.0, 1.0);
                    let started = isOut & ((curD & 4u) != 0u);
                    let tgt = f32(curD & 1u);
                    sl = select(sl, tgt, started & (slInit == 0u));
                    slInit = select(slInit, 1u, started);
                    sl = select(sl, sl + clamp(tgt - sl, -dsl, dsl), started);
                    let driving = started & ((curD & 2u) != 0u);
                    let ld = (!driving) & loadOn;
                    let gUp = select(select(0.0, select(c4.x * k, c5.w, cl), ld), sgn * c3.x * k * sl, driving);
                    let vUp = select(select(refG + c4.y, refG - 0.5, cl), refV - c3.y, driving);
                    let gDn = select(select(0.0, c5.w, ld & cl), sgn * c3.z * k * (1.0 - sl), driving);
                    let vDn = select(refV + 0.5, refG + c3.w, driving);
                    let icc = select(0.0, mix(c4.w, c4.z, sl), driving);
                    let gU = select(0.0, abs(gUp), (gUp < 0.0) | (V1 < vUp));
                    let gD = select(0.0, abs(gDn), (gDn < 0.0) | (V1 > vDn));
                    let pinC = vec2<f32>(gU + gD, gU * vUp + gD * vDn);
                    shC${w}[oC1] = pinC;
                    shB${w}[oB] = vec2<u32>(select(0u, inS << ib, hasIn), inT);
                    shQ${w}[oQ] = vec2<u32>(pack2x16float(vec2<f32>(select(0.0, gU * (vUp - V1), cnt), select(0.0, gD * (V1 - vDn), cnt))), B(icc));
                } else {
                    let ww = shW${r}[iI];
                    // ---- 足（待ちの側）
                    let run = t >= 2u;
                    let wen = (ww.y >> ob) & 1u;
                    let wnt = select(dX, (ww.x >> ob) & 1u, wen == 1u);
                    let first = t == 2u;
                    dW = select(dW + DT, 1e6, first); dX = select(dX, wnt, first); dY = select(dY, wen, first); dT = select(dT, 0.0, first);
                    let same = (wnt == dX) & (wen == dY);
                    var hh = t * 747796405u + seed; hh ^= hh >> 16u; hh *= 0x7feb352du; hh ^= hh >> 15u;
                    let rnd = f32(hh >> 8u) * ${1 / 16777216};
                    // 出したい値が変わったら、「原因の入力が変わった刻み（ww.z）+ 伝搬遅延」の刻みに切り替わるよう予約する。
                    // 途中の行を通る位相のずれも、ブロックをまたぐ遅れも、この引き算で消える（−2 は精密版と刻みを合わせる分）。
                    // 予約はすぐ公開する（足の側が、その刻みまで待つ）。予約の刻みが過ぎてから届いたら、届いた刻みに切り替わる
                    let startNow = run & (!same) & (dT == 0.0);
                    dJ = select(dJ, select((rnd - 0.5) * 0.04, rnd, dW < 2.5 * c2.x), startNow);
                    dE = select(dE, ww.z + u32(max(1.0, ceil((tpdB + c2.x * dJ) / DT) - 2.0)), startNow);
                    dT = select(dT, select(dT + DT, 0.0, same), run);
                    let fire = run & (!same) & (((t + 1u - dE) & 0x1fffffffu) < 0x10000000u);
                    let fly = run & (!same) & (!fire);
                    dX = select(dX, wnt, fire); dY = select(dY, wen, fire); dT = select(dT, 0.0, fire); dW = min(select(dW, 0.0, fire), 1e6);
                    // ---- 電流の行（足が公開した (押し出した電流と引き込んだ電流を 16 ビットずつ, 自己消費) を足す）
                    var qq = shQ${r}[iQ]; var qs = vec3<f32>(unpack2x16float(qq.x), Fl(qq.y));
                    ${rep(o.KQ - 1, j => `qq = shQ${r}[iQ + ${j + 1}u]; qs += vec3<f32>(unpack2x16float(qq.x), Fl(qq.y));`)}
                    shD${w}[oD] = select(0u, select(dX | (dY << 1u), wnt | (wen << 1u), fly) | 4u | ((select(t, dE, fly) & 0x1fffffffu) << 3u), run);
                    shQ${w}[oQ] = vec2<u32>(pack2x16float(qs.xy), B(qs.z));
                    shS${w}[oS] = vec4<f32>(qs.x, qs.y, qs.z / 5.0, 0.0);
                }
                } else if (grp == 2u) {
                    let V1 = shV${r}[iV1]; let V2 = shV${r}[iV2];
                    var pb = shB${r}[iB]; var pOr = pb.x; var pT = pb.y;        // (入力のビット, いちばん新しく変わった刻み)
                    ${rep(o.KB - 1, j => `pb = shB${r}[iB + ${j + 1}u]; pOr |= pb.x; pT = max(pT, pb.y);`)}
                    // ---- IC の中身（表）と、束ねる行
                    let aa = select(aRef, 1.0, t <= 1u);
                    rV += aa * (V1 - rV);
                    rG += aa * (V2 - rG);
                    let inb = pOr | xb;
                    let li = vec4<u32>(inb & 31u);
                    let lut = dot(((m0 >> li) & vec4<u32>(1u)) << vec4<u32>(0u, 1u, 2u, 3u), vec4<u32>(1u)) | dot(((m1 >> li) & vec4<u32>(1u)) << vec4<u32>(4u, 5u, 6u, 7u), vec4<u32>(1u));
                    shB${w}[oB] = vec2<u32>(inb, pT);
                    shW${w}[oI] = vec4<u32>(lut, 0xffffffffu, pT, 0u);
                    shR${w}[oI] = vec2<f32>(rV, rG);
                } else if (grp == 3u) {
                    var GS = shC${r}[iC]; ${rep(o.KC - 1, j => `GS += shC${r}[iC + ${j + 1}u];`)}
                    // ---- 接点
                    nv = select((c2.x * nv + DT * GS.y) / (c2.x + DT * GS.x), c2.y * select(1.0, min(1.0, f32(t + 1u) * DT / rise), rise > 0.0), isFixed);
                    shV${w}[oV] = nv;
                    shC${w}[oC1] = GS;
                } else if (grp == 4u) {
                    let V1 = shV${r}[iV1]; let V2 = shV${r}[iV2];
                    let rr = shR${r}[iI]; let refV = rr.x; let refG = rr.y;
                    let ss = shS${r}[iI];
                    // ---- 抵抗・スイッチ・LED
                    let dx = (V1 - V2) / c2.y;
                    let ex = exp(min(dx, ${DIODE_XMAX}.0));
                    let gd = c2.x * ex / c2.y;
                    let curL = select(c2.x * (ex - 1.0), gd * c2.y * (1.0 + dx - ${DIODE_XMAX}.0), dx > ${DIODE_XMAX}.0);
                    let partA = select(vec2<f32>(gR, gR * V2), vec2<f32>(gd, gd * V1 - curL), isLed);
                    let partB = select(vec2<f32>(gR, gR * V1), vec2<f32>(gd, gd * V2 + curL), isLed);
                    // ---- 電源の足
                    let gcc = ss.z;
                    let gS = select(0.0, gcc, V1 > refG);
                    let supC = select(vec2<f32>(0.0, gcc * max(0.0, refV - refG) + ss.y), vec2<f32>(gS, gS * refG - ss.x), isSupV);
                    shC${w}[oC1] = select(supC, partA, isPart);
                    shC${w}[oC2] = partB;
                }${o.heavy ? `
                else if (grp == 5u) {
                    let V1 = shV${r}[iV1]; let V2 = shV${r}[iV2];
                    var pb = shB${r}[iB]; var pOr = pb.x; var pT = pb.y;        // (入力のビット, いちばん新しく変わった刻み)
                    ${rep(o.KB - 1, j => `pb = shB${r}[iB + ${j + 1}u]; pOr |= pb.x; pT = max(pT, pb.y);`)}
                    let firstT = t <= 1u;
                    let aa = select(aRef, 1.0, firstT);
                    rV += aa * (V1 - rV);
                    rG += aa * (V2 - rG);
                    let inb = pOr | xb;
                    // 発振器: 半周期ごとに反転（毎刻み動くので、関数を呼ばずにここで持つ）
                    let phN = select(ph, 0.0, firstT) + DT;
                    let flip = phN >= c3.y;
                    ph = select(phN, min(phN - c3.y, c3.y), flip);
                    hW = select(hW, select(hW, 0u, firstT) ^ u32(flip), isOsc);
                    hT = select(hT, t - 1u, isOsc & flip);
                    hE = select(hE, 1u, isOsc);
                    // そのほか: 入力が変わった刻みだけ中身を進める（装置は毎刻み）。余りの行は呼ばない（捨て場の値で、よその IC の状態を壊す）
                    if (isHeavy & ((inb != hIn) | firstT | isTime)) {
                        let res = heavy(hKind, hX, hLut, hMask, hPrm, inb, firstT);
                        hW = res.x; hE = res.y; hIn = inb; hT = pT;
                    }
                    shB${w}[oB] = vec2<u32>(inb, pT);
                    shW${w}[oI] = vec4<u32>(hW, hE, hT, 0u);
                    shR${w}[oI] = vec2<f32>(rV, rG);
                }` : ''}
`;

    // 共有メモリの配列。1 回の読み書きで 1 組を取れるように、組ごとにベクトルで持つ。どれも 2 面（1 刻みごとに、読む面と書く面が入れ替わる）
    const ARRAYS = [
        ['V', 'f32', 1, '接点の電圧'],
        ['C', 'vec2<f32>', 2, '接点の枠 (g, s)'],
        ['B', 'vec2<u32>', 2, '入力のビットの枠 (ビット, 変わった刻み)'],
        ['Q', 'vec2<u32>', 2, '電流の枠 (押し出した電流と引き込んだ電流を 16 ビットずつ, 自己消費)'],
        ['W', 'vec4<u32>', 4, 'IC が出したい値 (値, 出すか, 原因の入力が変わった刻み, -)'],
        ['R', 'vec2<f32>', 2, 'IC の基準 (電源, GND)'],
        ['S', 'vec4<f32>', 4, 'IC の電流の合計 (押し出した, 引き込んだ, 自己消費の g, -)'],
        ['D', 'u32', 1, '待ちの行が公開する (値, 出すか << 1, 始まったか << 2, 切り替える刻み << 3)'],
    ];
    const wgslLoad = (ty, at) => ty === 'f32' ? `Fl(storeIn[so + ${at}])` : ty === 'u32' ? `storeIn[so + ${at}]`
        : ty === 'vec2<f32>' ? `vec2<f32>(Fl(storeIn[so + ${at}]), Fl(storeIn[so + ${at} + 1u]))` : ty === 'vec2<u32>' ? `vec2<u32>(storeIn[so + ${at}], storeIn[so + ${at} + 1u])`
        : ty === 'vec4<u32>' ? `vec4<u32>(storeIn[so + ${at}], storeIn[so + ${at} + 1u], storeIn[so + ${at} + 2u], storeIn[so + ${at} + 3u])`
        : `vec4<f32>(Fl(storeIn[so + ${at}]), Fl(storeIn[so + ${at} + 1u]), Fl(storeIn[so + ${at} + 2u]), Fl(storeIn[so + ${at} + 3u]))`;
    const wgslSave = (ty, at) => ty === 'f32' ? `storeOut[so + ${at}] = B(q);` : ty === 'u32' ? `storeOut[so + ${at}] = q;`
        : ty === 'vec2<f32>' ? `storeOut[so + ${at}] = B(q.x); storeOut[so + ${at} + 1u] = B(q.y);` : ty === 'vec2<u32>' ? `storeOut[so + ${at}] = q.x; storeOut[so + ${at} + 1u] = q.y;`
        : ty === 'vec4<u32>' ? `storeOut[so + ${at}] = q.x; storeOut[so + ${at} + 1u] = q.y; storeOut[so + ${at} + 2u] = q.z; storeOut[so + ${at} + 3u] = q.w;`
        : `storeOut[so + ${at}] = B(q.x); storeOut[so + ${at} + 1u] = B(q.y); storeOut[so + ${at} + 2u] = B(q.z); storeOut[so + ${at} + 3u] = B(q.w);`;

    const wgsl = (o) => /* wgsl */ `
struct Run { n: u32, tick: u32, r0: u32, r1: u32, rise: f32, r2: f32, r3: f32, r4: f32 }
@group(0) @binding(0) var<uniform> U: Run;
@group(0) @binding(1) var<storage, read> tab: array<vec4<u32>>;         // 行ごとに 9 個
@group(0) @binding(2) var<storage, read_write> rst: array<vec4<u32>>;   // 行ごとに 5 個（行が自分だけで使う値）
@group(0) @binding(3) var<storage, read> storeIn: array<u32>;           // 公開された値の全体（前のディスパッチの終わりの値）
@group(0) @binding(4) var<storage, read_write> storeOut: array<u32>;    // このディスパッチの終わりの値を書く先（ディスパッチごとに storeIn と入れ替わる）
@group(0) @binding(5) var<storage, read> inputs: array<u32>;
@group(0) @binding(6) var<storage, read> gmap: array<u32>;              // ブロックごとの、共有メモリの場所 → 全体の場所 × 2 + 自分が書く値か（NONE = 写さない）
const NONE = 0xffffffffu;
${o.heavy ? `@group(0) @binding(7) var<storage, read> icDef: array<u32>;
@group(0) @binding(8) var<storage, read_write> icState: array<u32>;
fn P(par: u32, k: u32) -> f32 { return bitcast<f32>(icDef[par + k]); }` : ''}
const NT = ${o.NT}u;
const NB = ${o.NB}u;      // ブロック（ワークグループ）の数
const DT: f32 = ${o.dt};
${ARRAYS.map(([n, ty, , note]) => `var<workgroup> sh${n}0: array<${ty}, ${o.size[n]}>; var<workgroup> sh${n}1: array<${ty}, ${o.size[n]}>;      // ${note}`).join('\n')}
fn B(x: f32) -> u32 { return bitcast<u32>(x); }
fn Fl(x: u32) -> f32 { return bitcast<f32>(x); }
${o.heavy ? `${o.kindsSrc}
fn heavy(kind: u32, X: u32, lutStart: u32, mask: u32, prm: f32, inb: u32, first: bool) -> vec2<u32> {
    var res = vec2<u32>(0u, 0xffffffffu);
    switch (kind) {
${o.kinds.map(k => `        case ${k}u: { ${HEAVY_CALL[k]} }`).join('\n')}
        default: {}
    }
    return res;
}` : ''}

@compute @workgroup_size(${o.NT})
fn main(@builtin(local_invocation_index) i: u32, @builtin(workgroup_id) wid: vec3<u32>) {
    // ワークグループ 1 個 = ブロック 1 個。同じ回路を何個も同時に流すとき（opt.copies）は、ブロックの並びを個数ぶん繰り返す
    // （行の表は共通で、状態と公開された値は 1 個ぶんずつ）
    let blk = wid.x % NB;
    let ri = wid.x * NT + i;            // 状態の行
    let ti = blk * NT + i;              // 表の行
    let so = (wid.x / NB) * ${o.SH}u;
    let go = blk * ${o.GM}u;
    // 公開された値を共有メモリへ写す。ほかのブロックが書く値は、ここで読んだもの（前のディスパッチの終わりの値）をこのディスパッチの間ずっと使う
${ARRAYS.map(([n, ty, w]) => `    for (var j = i; j < ${o.size[n]}u; j += NT) { let g = gmap[go + ${o.lbase[n]}u + j]; if (g != NONE) { let q = ${wgslLoad(ty, '(g >> 1u)')}; sh${n}0[j] = q; sh${n}1[j] = q; } }`).join('\n')}
    // 行の表: 読む場所、書く場所、旗、係数
    let T0 = tab[9u * ti]; let T1 = tab[9u * ti + 1u]; let T2 = tab[9u * ti + 2u]; let T3 = tab[9u * ti + 3u]; let T4 = tab[9u * ti + 4u];
    let c2 = bitcast<vec4<f32>>(tab[9u * ti + 5u]);
    let c3 = bitcast<vec4<f32>>(tab[9u * ti + 6u]);
    let m0 = tab[9u * ti + 7u]; let m1 = tab[9u * ti + 8u];       // IC の中身: 表（出力のビットごとの 32 ビット）。ほかの行: 係数
    let c4 = bitcast<vec4<f32>>(m0);
    let c5 = bitcast<vec4<f32>>(m1);
    let grp = T0.x;
    let iV1 = T0.y; let iV2 = T0.z; let iI = T0.w;
    let iC = T1.x; let iB = T1.y; let iQ = T1.z; let iD = T1.w;
    let oV = T2.x; let oC1 = T2.y; let oC2 = T2.z; let oB = T2.w;
    let oQ = T3.x; let oI = T3.y; let oS = T3.z; let oD = T3.w;
    let ob = T4.x & 31u; let ib = (T4.x >> 5u) & 31u; let fl = T4.x >> 10u;
    let hasIn = (fl & ${F_IN}u) != 0u; let isOut = (fl & ${F_OUT}u) != 0u; let loadOn = (fl & ${F_LOAD}u) != 0u; let cnt = (fl & ${F_CNT}u) != 0u;
    let isSupV = (fl & ${F_SUPV}u) != 0u; let isLed = (fl & ${F_LED}u) != 0u; let isFixed = (fl & ${F_FIXED}u) != 0u;
    let isPart = (fl & ${F_PART}u) != 0u;
    let isOsc = (fl & ${F_OSC}u) != 0u; let isTime = (fl & ${F_TIME}u) != 0u; let isHeavy = (fl & ${F_HEAVY}u) != 0u;
${o.heavy ? `    // 重い IC: 種類、状態の位置、表の位置、番地のマスク、定数
    let hPar = icDef[8u * T4.w + 4u];
    let hLut = icDef[8u * T4.w + 2u];
    let hKind = icDef[hPar + 18u]; let hX = icDef[hPar + 19u]; let hMask = icDef[hPar + 20u]; let hPrm = P(hPar, 21u);` : ''}
    let xb = select(0u, T4.y, (fl & ${F_IC}u) != 0u);           // IC の中身: つながっていない入力のビット
    let sw = select(0u, T4.y, (fl & ${F_SW}u) != 0u);
    let pressed = ((inputs[sw >> 5u] >> (sw & 31u)) & 1u) == 1u;
    let gR = select(1.0 / c2.x, 0.0, ((fl & ${F_SW}u) != 0u) & (!pressed));
    let nTicks = U.n; let tick0 = U.tick; let rise = U.rise;
    let mis = (f32((iI * 5u + ob * 3u) % 7u) - 3.0) * 0.015;
    let seed = iI * 17u + ob * 31u;
    let thHi = c2.z + c2.w; let thLo = c2.z - c2.w;
    let dsl = DT / c2.y;
    let tpdB = c2.x * (1.0 + mis);      // 待ちの行: 伝搬遅延（IC ごとのばらつき込み）
    let aRef = min(1.0, DT / c3.x);
    let cl = c5.w > 0.0;
    let sgn = select(1.0, -1.0, c5.z > 0.5);
    // 行が自分だけで使う値
    let q0 = bitcast<vec4<f32>>(rst[5u * ri]); let q1 = bitcast<vec4<f32>>(rst[5u * ri + 1u]); let q2 = rst[5u * ri + 2u]; let q3 = rst[5u * ri + 3u]; let q4 = rst[5u * ri + 4u];
    var nv = q0.x; var sl = q0.y; var dT = q0.z; var dJ = q0.w;
    var dW = q1.x; var rV = q1.y; var rG = q1.z; var ph = q1.w;
    var hW = q3.x; var hE = q3.y; var hIn = q3.z; var hT = q3.w;       // 重い IC: 出したい値、出すか、前に見た入力、原因の入力が変わった刻み
    var inT = q4.x; var curD = q4.y; var dE = q4.z;                    // 足: 入力が変わった刻み、取り込んだ待ちの値。待ち: 切り替える刻み
    var inS = q2.x; var slInit = q2.y; var dX = q2.z; var dY = q2.w;
    workgroupBarrier();
    for (var kk = 0u; kk < nTicks; kk += 2u) {
        {   let t = tick0 + kk;
${wgslTick(o, 0, 1)}        }
        workgroupBarrier();
        {   let t = tick0 + kk + 1u;
${wgslTick(o, 1, 0)}        }
        workgroupBarrier();
    }
    rst[5u * ri] = bitcast<vec4<u32>>(vec4<f32>(nv, sl, dT, dJ));
    rst[5u * ri + 1u] = bitcast<vec4<u32>>(vec4<f32>(dW, rV, rG, ph));
    rst[5u * ri + 2u] = vec4<u32>(inS, slInit, dX, dY);
    rst[5u * ri + 3u] = vec4<u32>(hW, hE, hIn, hT);
    rst[5u * ri + 4u] = vec4<u32>(inT, curD, dE, 0u);
    // 自分が書く値だけを書き戻す
${ARRAYS.map(([n, ty, w]) => `    for (var j = i; j < ${o.size[n]}u; j += NT) { let g = gmap[go + ${o.lbase[n]}u + j]; if (g != NONE && (g & 1u) == 1u) { let q = sh${n}0[j]; ${wgslSave(ty, '(g >> 1u)')} } }`).join('\n')}
}
`;

    // 一覧を cap 個以下になるまで cap 個ずつまとめる。mk(先頭の枠) がまとめる行を作り、put(もの, 枠) が公開先を決める。alloc(数) が枠を取る。
    // 戻り値: { block: 残ったものの枠の先頭, levels: 挟んだ段の数 }
    function tree(list, cap, alloc, put, mk) {
        let levels = 0;
        while (list.length > cap) {
            const next = [];
            for (let k = 0; k < list.length; k += cap) {
                const grp = list.slice(k, k + cap);
                if (grp.length === 1) { next.push(grp[0]); continue; }
                const block = alloc(cap), m = mk(block);
                grp.forEach((x, j) => put(x, block + j));
                next.push(m);
            }
            list = next; levels++;
        }
        const block = alloc(cap);
        list.forEach((x, j) => put(x, block + j));
        return { block, levels };
    }

    // f = SimEngine.flatten の結果。opt: { dt = 1 [ns], initV = 接点の始めの電圧, chunk = 1 回のディスパッチの刻み数 }
    async function createTensor(device, f, opt = {}) {
        if (f.partType.some(t => t >= 6)) throw new Error('createTensor: コンデンサ・電圧源・オペアンプのある回路は未対応です');
        const COPIES = opt.copies ?? 1;
        const dt = opt.dt ?? 1, N = f.N, EP = f.EP, NI = f.ic?.NI ?? 0, def = f.ic?.def;
        if (f.EL) throw new Error('createTensor: 配線素子のある回路には未対応です');
        const defF = NI ? new Float32Array(def.buffer, def.byteOffset, def.length) : null;
        const free = (n) => f.nodeC[n] > 0;
        // ---- 接点の枠。部品の端 1 つが、接点の枠 1 つへ (g, s) を公開する。接点が読む枠は KC 個（4 個まで）。
        // 部品の多い接点は、足し算の行（KC 個の枠を足して、親の枠 1 つへ公開する）を間に挟む。挟んだ分だけ、その部品の影響は 1 刻み遅れる
        const srcOf = Array.from({ length: N }, () => []);     // 接点ごとの、公開する側の一覧（{ part, side } か { adder }）
        for (let p = 0; p < EP; p++) {
            const ty = f.partType[p];
            if (ty === 1) throw new Error('createTensor: NMOS には未対応です');
            srcOf[f.partA[p]].push({ part: p, side: 0 });
            if (ty !== 5) srcOf[f.partB[p]].push({ part: p, side: 1 });
        }
        let maxDeg = 1; for (let n = 0; n < N; n++) if (free(n)) maxDeg = Math.max(maxDeg, srcOf[n].length);
        const KC = opt.KC ?? Math.min(4, maxDeg);
        let M = 0;
        const slotOf = new Int32Array(EP * 2).fill(-1), nodeBlock = new Uint32Array(N), adders = [];    // adders: { block, out }
        for (let n = 0; n < N; n++) {
            if (!free(n)) continue;     // 電圧が決まっている接点へ公開する値は、誰も読まないので捨て場へ書く
            nodeBlock[n] = tree(srcOf[n], KC, (k) => { const b = M; M += k; return b; },
                (x, at) => { if (x.adder) x.adder.out = at; else slotOf[2 * x.part + x.side] = at; },
                (block) => { const ad = { block, out: -1, node: n }; adders.push(ad); return { adder: ad }; }).block;
        }
        // ---- IC の足。入力のある足は、入力のビットの枠 1 つへ公開する（IC の中身が KB 個を読む。多い IC は束ねる行を挟む）。
        // どの足も、電流の枠 1 つへ公開する（電流の行が KQ 個ずつ足して、いちばん上の行が電源の足へ届ける）
        const pinRow = new Map(), icInfo = [], delays = [];     // delays: 出力のある足の、待ちの行
        let maxIn = 1, maxPins = 1;
        for (let i = 0; i < NI; i++) {
            const h = 8 * i, par = def[h + 4], list = [];
            let xbits = 0, nIn = 0, outBits = 0;
            for (let p = 0; p < def[h + 1]; p++) {
                const o = def[h] + 4 * p, node = def[o], role = def[o + 1], bit = def[o + 2], pe = def[o + 3];
                if (role === 2 || role === 3) { if (pe !== NONE) pinRow.set(pe, { ic: i, role, par, sup: true }); continue; }
                const obit = role === 0 ? 255 : bit & 0xff, ibit = role === 0 ? bit : role === 4 ? bit >> 8 : 255;
                if (ibit !== 255) nIn = Math.max(nIn, ibit + 1);
                if (obit !== 255) outBits = Math.max(outBits, obit + 1);
                if (node === NONE || pe === NONE) { if (ibit !== 255) xbits |= 1 << ibit; continue; }
                const pr = { ic: i, role, ob: obit, ib: ibit, par, bAt: -1, qAt: -1, lag: 0, d: 0 };
                if (role !== 0) { pr.d = delays.length; delays.push(pr); }
                pinRow.set(pe, pr); list.push(pr);
            }
            // 入力 5 本・出力 8 本までの表は、出力のビットごとの 32 ビットに直す（入力の組み合わせ x の答えが、ビット x）。
            // 引くのはシフト 1 回で、メモリを読まない。それより大きい表と、表でない IC は「重い IC」の行にする
            const kind = def[par + 18] ?? 0, heavy = kind !== 0 || nIn > 5 || outBits > 8;
            const masks = new Uint32Array(8), lut = def[h + 2];
            if (!heavy) for (let x = 0; x < (1 << nIn); x++) for (let b = 0; b < 8; b++) if (def[lut + x] >>> b & 1) masks[b] |= 1 << x;
            const info = { list, ins: list.filter(pr => pr.ib !== 255), xbits, masks, kind, heavy };
            icInfo.push(info);
            maxIn = Math.max(maxIn, info.ins.length); maxPins = Math.max(maxPins, list.length);
        }
        const KB = opt.KB ?? Math.min(8, maxIn), KQ = opt.KQ ?? Math.min(4, maxPins);
        let MB = 0, MQ = 0;
        const gathers = [], qrows = [];     // gathers: { block, out }、qrows: { block, out, top（いちばん上なら IC の番号、ほかは -1） }
        icInfo.forEach((info, i) => {
            const tb = tree(info.ins, KB, (k) => { const b = MB; MB += k; return b; },
                (x, at) => { if (x.g) x.g.out = at; else x.bAt = at; },
                (block) => { const g = { block, out: -1, ic: i }; gathers.push(g); return { g }; });
            info.bBlock = tb.block;
            for (const pr of info.list) pr.lag = LAG_TICKS + tb.levels;
            const tq = tree(info.list, KQ, (k) => { const b = MQ; MQ += k; return b; },
                (x, at) => { if (x.q) x.q.out = at; else x.qAt = at; },
                (block) => { const q = { block, out: -1, top: -1, ic: i }; qrows.push(q); return { q }; });
            qrows.push({ block: tq.block, out: -1, top: i, ic: i });
        });
        const NA = adders.length, NG = gathers.length, ND = delays.length, NQ = qrows.length;
        const R_PART = N, R_IC = N + EP, R_AD = R_IC + NI, R_G = R_AD + NA, R_D = R_G + NG, R_Q = R_D + ND, NR = R_Q + NQ, WARP = opt.warp ?? 32;
        const L = device.limits;

        // ---- 行の一覧（作った順）。読む場所・書く場所は、まだ全体の番号（書かなければ捨て場）
        //   iV1 iV2 oV = 接点、iC = 接点の枠の先頭（KC 個）、oC1 oC2 = 接点の枠、iB = ビットの枠の先頭（KB 個）、oB = ビットの枠、
        //   iQ = 電流の枠の先頭（KQ 個）、oQ = 電流の枠、iI oI oS = IC、iD oD = 待ち
        const rowsD = new Array(NR);
        const row = (r, kind, o) => { rowsD[r] = { kind, o }; };
        const v0 = (n) => free(n) ? (opt.initV?.[n] ?? 0) : (f.riseNs > 0 ? 0 : f.nodeFixed[n]);
        const slot = (p, side) => slotOf[2 * p + side] < 0 ? undefined : slotOf[2 * p + side];
        for (let n = 0; n < N; n++)         // 接点: 係数 (容量, 決まっている電圧)
            row(n, 0, { iC: free(n) ? nodeBlock[n] : undefined, oV: n, fl: free(n) ? 0 : F_FIXED, c: [free(n) ? f.nodeC[n] : 1, f.nodeFixed[n]] });
        for (let p = 0; p < EP; p++) {
            const r = R_PART + p, ty = f.partType[p];
            if (ty !== 5) {                 // 抵抗・スイッチ・LED: 係数 (定数 2 つ)、整数 1 = スイッチの番号
                row(r, 1, { iV1: f.partA[p], iV2: f.partB[p], oC1: slot(p, 0), oC2: slot(p, 1), fl: F_PART | (ty === 4 ? F_LED : 0) | (ty === 2 ? F_SW : 0), x0: f.partG[p], c: [f.partP0[p], f.partP1[p] || 1] });
                continue;
            }
            const pr = pinRow.get(p);
            if (!pr) throw new Error(`createTensor: 足の部品 ${p} に IC がありません`);
            const par = pr.par, clampG = defF[par + 17];
            if (pr.sup) { row(r, 3, { iV1: f.partA[p], iI: pr.ic, oC1: slot(p, 0), fl: pr.role === 2 ? F_SUPV : 0 }); continue; }
            // 足（電気の側）: 係数 16 個（伝搬遅延, なまり, しきい値, ヒステリシス / 駆動 4 つ / 入力の負荷 2 つ, 自己消費 2 つ / 電源の下限, 幅, 両方向, 保護ダイオード）
            row(r, 2, { iV1: f.partA[p], iI: pr.ic, iD: pr.role !== 0 ? pr.d : undefined, oC1: slot(p, 0), oB: pr.ib !== 255 ? pr.bAt : undefined, oQ: pr.qAt, ob: pr.ob, ib: pr.ib === 255 ? 0 : pr.ib,
                fl: (pr.ib !== 255 ? F_IN : 0) | (pr.role !== 0 ? F_OUT : 0) | (pr.role !== 1 ? F_LOAD : 0) | (pr.role === 0 && clampG > 0 ? 0 : F_CNT),
                c: [...defF.subarray(par, par + 14), defF[par + 16], defF[par + 17]] });
        }
        for (let i = 0; i < NI; i++) {      // IC の中身: 整数 1 = つながっていない入力のビット、係数 (-, -, -, -)、(基準電圧の時定数)、表 8 語
            const h = 8 * i, par = def[h + 4], info = icInfo[i];
            // 重い IC: 整数 3 = IC の番号、係数 (基準電圧の時定数, 発振器の半周期)
            row(R_IC + i, info.heavy ? 10 : 4, { iV1: def[h + 5] === NONE ? undefined : def[h + 5], iV2: def[h + 6] === NONE ? undefined : def[h + 6], iB: info.bBlock, oI: i, x0: info.xbits, x2: i,
                fl: F_IC | (info.kind === 4 ? F_OSC : info.heavy ? F_HEAVY : 0) | (TIME_KINDS.includes(info.kind) ? F_TIME : 0),
                c: [1, 1, 1, 1, defF[par + 14], info.kind === 4 ? defF[par + 21] : 1], m: info.heavy ? null : info.masks });
        }
        adders.forEach((ad, k) => row(R_AD + k, 5, { iC: ad.block, oC1: ad.out }));
        gathers.forEach((g, k) => row(R_G + k, 6, { iB: g.block, oB: g.out }));
        delays.forEach((pr, d) => row(R_D + d, 7, { iI: pr.ic, oD: d, ob: pr.ob, x1: pr.lag, c: defF.subarray(pr.par, pr.par + 4) }));    // 足（待ちの側）: 整数 2 = 位相のずれの刻み数
        qrows.forEach((q, k) => row(R_Q + k, 8, { iQ: q.block, oQ: q.top < 0 ? q.out : undefined, oS: q.top < 0 ? undefined : q.top }));

        // ---- ブロックに分ける。1 つのワークグループは 1,024 スレッドまでで、GPU の演算器 1 個で動く。
        // 分けてよいのはデジタルの線（足 → IC の中身の入力のビット、待ち → 足、IC の基準と電流）だけ。
        // アナログでつながるもの（接点と、そこへ (g, s) を公開する部品・足・足し算の行。抵抗などでつながる接点どうし）は 1 つの塊にして、分けない。
        // IC の中身・束ねる行・待ちの行・電流の行も 1 つの塊。ブロックをまたぐ値は、1 回のディスパッチ（CHUNK 刻み）ぶん遅れて届く
        const uf = new Int32Array(NR).map((_, k) => k);
        const find = (x) => { while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; } return x; };
        const union = (a, b) => { a = find(a); b = find(b); if (a !== b) uf[Math.max(a, b)] = Math.min(a, b); };
        for (let n = 0; n < N; n++) if (free(n)) for (const x of srcOf[n]) union(n, R_PART + x.part);
        adders.forEach((ad, k) => union(R_AD + k, ad.node));
        gathers.forEach((g, k) => union(R_G + k, R_IC + g.ic));
        delays.forEach((pr, d) => union(R_D + d, R_IC + pr.ic));
        qrows.forEach((q, k) => union(R_Q + k, R_IC + q.ic));
        const links = [];       // 塊どうしのデジタルのつながり（足の行, IC の行）
        for (let p = 0; p < EP; p++) {
            if (f.partType[p] !== 5) continue;
            const ic = pinRow.get(p).ic;
            if (!free(f.partA[p])) union(R_PART + p, R_IC + ic); else links.push([R_PART + p, R_IC + ic]);
        }
        // またぐ遅れは、入力の側と出力の側で CHUNK 刻みずつ。伝搬遅延がそれより短い IC は、出力の切り替えが間に合わない（遅れて届く）。
        // そういう速い IC は分け目にしない: つながる線の塊と 1 つにまとめる（速い順。まとめると 1 ブロックに入らなくなるなら、あきらめて数える）
        const MAX_ROWS = Math.min(opt.maxRows ?? 896, L.maxComputeInvocationsPerWorkgroup);
        const oneBlock = NR + NGROUP * (WARP - 1) <= MAX_ROWS;
        const CHUNK = Math.max(2, Math.ceil((opt.chunk ?? (oneBlock ? 32768 : 16)) / 2) * 2);
        let lateIcs = 0;
        if (!oneBlock) {
            const csize = new Map();
            for (let r = 0; r < NR; r++) { const c = find(r); csize.set(c, (csize.get(c) ?? 0) + 1); }
            const fast = [];
            for (let i = 0; i < NI; i++) { const tpd = defF[def[8 * i + 4]]; if (tpd * 0.93 < 2 * CHUNK + 8) fast.push([tpd, i]); }
            fast.sort((a, b) => a[0] - b[0]);
            for (const [, i] of fast) {
                let late = false;
                for (const [a, b] of links) {
                    if (b !== R_IC + i) continue;
                    const x = find(a), y = find(b);
                    if (x === y) continue;
                    if (csize.get(x) + csize.get(y) > MAX_ROWS * 0.6) { late = true; continue; }
                    union(x, y);
                    const z = find(x); csize.set(z, csize.get(x) + csize.get(y));
                }
                if (late) lateIcs++;
            }
        }
        const members = new Map();
        for (let r = 0; r < NR; r++) { const c = find(r); if (!members.has(c)) members.set(c, []); members.get(c).push(r); }
        const near = new Map();
        for (const [a, b] of links) { const x = find(a), y = find(b); if (x === y) continue; for (const [u, v] of [[x, y], [y, x]]) { if (!near.has(u)) near.set(u, new Set()); near.get(u).add(v); } }
        // 塊を、つながりをたどる順に並べて、入るだけ同じブロックへ詰める
        const order = [], seen = new Set();
        for (const c0 of members.keys()) {
            if (seen.has(c0)) continue;
            const queue = [c0]; seen.add(c0);
            while (queue.length) { const c = queue.shift(); order.push(c); for (const d of near.get(c) ?? []) if (!seen.has(d)) { seen.add(d); queue.push(d); } }
        }
        const padded = (cnt) => cnt.reduce((a, c) => a + Math.ceil(c / WARP) * WARP, 0);
        const blocks = [];      // { rows: [作った順の行], cnt: [組ごとの数] }
        const blockOf = new Int32Array(NR);
        let curB = null;
        for (const c of order) {
            const rs = members.get(c), add = new Array(NGROUP).fill(0);
            for (const r of rs) add[GROUP[rowsD[r].kind]]++;
            if (padded(add) > MAX_ROWS) throw new Error(`createTensor: アナログでつながった 1 つの塊が ${rs.length} 行あり、1 ブロック（${MAX_ROWS} 行）に入りません`);
            if (!curB || padded(curB.cnt.map((x, g) => x + add[g])) > MAX_ROWS) { curB = { rows: [], cnt: new Array(NGROUP).fill(0) }; blocks.push(curB); }
            for (const r of rs) { curB.rows.push(r); blockOf[r] = blocks.length - 1; }
            add.forEach((x, g) => { curB.cnt[g] += x; });
        }
        const NB = blocks.length;
        const NT = Math.max(...blocks.map(b => padded(b.cnt)));
        // ---- ブロックごとに、全体の番号 → ブロックの中の番号（共有メモリの場所）を決める。
        // まとめて読む枠（KC / KB / KQ 個の並び）を先に置いて、並びを保つ。あとは出てきた順
        const CLASS = { V: ['iV1', 'iV2', 'oV'], C: ['oC1', 'oC2'], B: ['oB'], Q: ['oQ'], I: ['iI', 'oI', 'oS'], D: ['iD', 'oD'] };
        const RUNS = { C: ['iC', KC], B: ['iB', KB], Q: ['iQ', KQ] };
        for (const b of blocks) {
            b.map = { V: new Map(), C: new Map(), B: new Map(), Q: new Map(), I: new Map(), D: new Map() };
            b.own = { V: new Set(), C: new Set(), B: new Set(), Q: new Set(), W: new Set(), S: new Set(), D: new Set() };
            for (const cl in RUNS) for (const r of b.rows) {
                const g = rowsD[r].o[RUNS[cl][0]];
                if (g !== undefined) { const at = b.map[cl].size; for (let j = 0; j < RUNS[cl][1]; j++) b.map[cl].set(g + j, at + j); }
            }
            for (const cl in CLASS) for (const r of b.rows) for (const key of CLASS[cl]) {
                const g = rowsD[r].o[key];
                if (g !== undefined && !b.map[cl].has(g)) b.map[cl].set(g, b.map[cl].size);
            }
            for (const r of b.rows) {
                const o = rowsD[r].o;
                if (o.oV !== undefined) b.own.V.add(o.oV);
                if (o.oC1 !== undefined) b.own.C.add(o.oC1);
                if (o.oC2 !== undefined) b.own.C.add(o.oC2);
                if (o.oB !== undefined) b.own.B.add(o.oB);
                if (o.oQ !== undefined) b.own.Q.add(o.oQ);
                if (o.oI !== undefined) b.own.W.add(o.oI);
                if (o.oS !== undefined) b.own.S.add(o.oS);
                if (o.oD !== undefined) b.own.D.add(o.oD);
            }
        }
        const maxOf = (cl) => Math.max(...blocks.map(b => b.map[cl].size));
        // 共有メモリの大きさ（どのブロックも同じ）。どの配列も、最後に捨て場（使わない結果の書き先、使わない読みの読み先）を持つ。
        // 捨て場は全行が同時に書くので中身は決まらないが、読んだ値は使われない。接点だけは「いつも 0」の場所も持つ（電源につながらない IC の基準）
        const V_TRASH = maxOf('V'), V_ZERO = V_TRASH + 1, C_TRASH = maxOf('C'), B_TRASH = maxOf('B'), Q_TRASH = maxOf('Q'), I_TRASH = maxOf('I'), D_TRASH = maxOf('D');
        const size = { V: V_TRASH + 2, C: C_TRASH + KC, B: B_TRASH + KB, Q: Q_TRASH + KQ, W: I_TRASH + 1, R: I_TRASH + 1, S: I_TRASH + 1, D: D_TRASH + 1 };
        // 公開された値の全体（store）の並びと、ブロックの中の並び（gmap）
        const gsize = { V: N, C: M, B: MB, Q: MQ, W: NI, R: NI, S: NI, D: ND }, base = {}, lbase = {};
        let SH = 0, GM = 0, shBytes = 0;
        for (const [n, ty, w] of ARRAYS) { base[n] = SH; SH += w * gsize[n]; lbase[n] = GM; GM += size[n]; shBytes += 2 * size[n] * (ty === 'vec4<f32>' ? 16 : 4 * w); }
        SH = Math.max(SH, 4);
        if (NT > L.maxComputeInvocationsPerWorkgroup) throw new Error(`createTensor: 行が ${NT} あり、1 つのワークグループ（${L.maxComputeInvocationsPerWorkgroup}）に入りません`);
        if (shBytes > L.maxComputeWorkgroupStorageSize) throw new Error(`createTensor: 共有メモリが ${shBytes} バイト要り、上限（${L.maxComputeWorkgroupStorageSize}）を超えます（opt.maxRows を小さくしてください）`);
        const gmap = new Uint32Array(NB * GM).fill(NONE);
        const CL_OF = { V: 'V', C: 'C', B: 'B', Q: 'Q', W: 'I', R: 'I', S: 'I', D: 'D' }, OWN_OF = { V: 'V', C: 'C', B: 'B', Q: 'Q', W: 'W', R: 'W', S: 'S', D: 'D' };
        let cuts = 0;
        blocks.forEach((b, k) => {
            for (const [n, , w] of ARRAYS) for (const [g, l] of b.map[CL_OF[n]]) {
                const own = b.own[OWN_OF[n]].has(g);
                gmap[k * GM + lbase[n] + l] = (base[n] + w * g) * 2 + (own ? 1 : 0);
            }
            for (const cl of ['B', 'D']) for (const g of b.map[cl].keys()) if (!b.own[cl].has(g)) cuts++;
        });

        // ---- 行の表（行ごとに 36 語）: (組, 読む接点 1, 読む接点 2, 読む IC)、(読む枠の先頭, 読むビットの枠の先頭, 読む電流の枠の先頭, 読む待ち)、
        //      (書く接点, 書く枠 1, 書く枠 2, 書くビットの枠)、(書く電流の枠, 書く IC, 書く電流の合計, 書く待ち)、
        //      (出力のビット | 入力のビット << 5 | 旗 << 10, 整数 1, 整数 2, 整数 3)、小数 16 個（IC の中身は後ろの 8 語が表）
        // 行は組ごとに並べ、組の境目を 32 行（GPU がまとめて動かすスレッドの束）にそろえる。余りは何もしない行（全部を捨て場へ）で、その場所の組に合わせる
        const TW = 36;
        const tab = new Uint32Array(NB * NT * TW), tabF = new Float32Array(tab.buffer);
        const rst = new Uint32Array(NB * NT * 20), rstF = new Float32Array(rst.buffer);
        const store = new Uint32Array(SH), storeF = new Float32Array(store.buffer);
        const rowAt = new Uint32Array(NR);      // 作った順の行 → 表の行（ブロック × NT + 位置）
        blocks.forEach((b, k) => {
            const lo = (cl, g, dflt) => g === undefined ? dflt : b.map[cl].get(g);
            const put = (q, grp, o) => {
                tab.set([grp, lo('V', o.iV1, V_ZERO), lo('V', o.iV2, V_ZERO), lo('I', o.iI, I_TRASH), lo('C', o.iC, C_TRASH), lo('B', o.iB, B_TRASH), lo('Q', o.iQ, Q_TRASH), lo('D', o.iD, D_TRASH),
                    lo('V', o.oV, V_TRASH), lo('C', o.oC1, C_TRASH), lo('C', o.oC2, C_TRASH), lo('B', o.oB, B_TRASH), lo('Q', o.oQ, Q_TRASH), lo('I', o.oI, I_TRASH), lo('I', o.oS, I_TRASH), lo('D', o.oD, D_TRASH),
                    (o.ob ?? 0) & 31 | ((o.ib ?? 0) & 31) << 5 | (o.fl ?? 0) << 10, o.x0 ?? 0, o.x1 ?? 0, o.x2 ?? 0], TW * q);
                tabF.fill(1, TW * q + 20, TW * q + TW);     // 使わない係数は 1（0 で割らないように）
                if (o.c) tabF.set(o.c, TW * q + 20);
                if (o.m) tab.set(o.m, TW * q + 28);
            };
            const at = []; let q = k * NT;
            for (let g = 0; g < NGROUP; g++) { at.push(q); const sz = Math.ceil(b.cnt[g] / WARP) * WARP; for (let j = b.cnt[g]; j < sz; j++) put(q + j, g, {}); q += sz; }
            for (; q < (k + 1) * NT; q++) put(q, NGROUP - 1, {});
            for (const r of b.rows) { const g = GROUP[rowsD[r].kind]; rowAt[r] = at[g]; put(at[g]++, g, rowsD[r].o); }
        });
        for (let n = 0; n < N; n++) { rstF[20 * rowAt[n]] = v0(n); storeF[base.V + n] = v0(n); }
        if (opt.skipGroups) for (let q = 0; q < NB * NT; q++) if (opt.skipGroups.includes(tab[TW * q])) tab[TW * q] = 9;      // 計測用: その組の行を止める

        const S = GPUBufferUsage.STORAGE, SRC = GPUBufferUsage.COPY_SRC, DST = GPUBufferUsage.COPY_DST;
        const buf = (data, usage) => { const b = device.createBuffer({ size: Math.max(16, data.byteLength), usage: usage | DST }); device.queue.writeBuffer(b, 0, data); return b; };
        const inputWords = new Uint32Array(Math.max(1, Math.ceil(f.inputs / 32)));
        const many = (a) => { if (COPIES === 1) return a; const b = new Uint32Array(a.length * COPIES); for (let k = 0; k < COPIES; k++) b.set(a, k * a.length); return b; };
        // 公開された値の全体は 2 面持つ: ディスパッチごとに「読む面」と「書く面」を入れ替える。
        // 1 面だと、先に終わったブロックの新しい値を、後から始まるブロックが読むことがあり、遅れが決まらない
        const tabBuf = buf(tab, S), rstBuf = buf(many(rst), S | SRC), storeBufs = [buf(many(store), S | SRC), buf(many(store), S | SRC)], inputBuf = buf(inputWords, S), gmapBuf = buf(gmap, S);
        // 刻みの数と時刻は、ディスパッチごとに違う値を渡す（まとめて 1 回で送るために、256 バイトおきに並べて、ずらして使う）
        const USLOTS = 256, UALIGN = Math.max(256, L.minUniformBufferOffsetAlignment);
        const runData = new ArrayBuffer(USLOTS * UALIGN), ru = new Uint32Array(runData), rf = new Float32Array(runData);
        const runBuf = device.createBuffer({ size: runData.byteLength, usage: GPUBufferUsage.UNIFORM | DST });
        // 重い IC があるときだけ、IC の定義と状態（ROM / RAM の中身、Z80 のレジスタ）を VRAM に置いて、中身の関数を組み込む
        const heavyKinds = [...new Set(icInfo.filter(x => x.heavy && x.kind !== 4).map(x => x.kind))].sort((a, b) => a - b);
        const heavy = icInfo.some(x => x.heavy), stateLen = f.ic?.stateLen ?? 0;
        if (heavy && COPIES > 1) throw new Error('createTensor: 重い IC のある回路は、まだ何個も同時には流せません（IC の状態が 1 個ぶんしか無い）');
        let defBuf = null, stateBuf = null;
        if (heavy) {
            const state0 = new Uint32Array(Math.max(4, stateLen));
            if (opt.initIc && opt.initIc.length === stateLen) state0.set(opt.initIc); else if (stateLen) f.ic.applyInit(state0);
            defBuf = buf(def, S); stateBuf = buf(state0, S | SRC);
        }
        const lit = (x) => Number.isInteger(x) ? x + '.0' : String(x);
        let code = wgsl({ NT, NB, SH, GM, size, lbase, KC, KB, KQ, dt: lit(dt), heavy, kinds: heavyKinds, kindsSrc: heavy ? global.SimEngine.icKindsWgsl(f.ic.ext) : '' });
        if (opt.patch) code = opt.patch(code);      // 計測用
        const module = device.createShaderModule({ code, label: 'tensor' });
        const errs = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error');
        if (errs.length) throw new Error('WGSL(tensor): ' + errs.map(m => `${m.lineNum}: ${m.message}`).join('\n'));
        // 配置は自分で決める（'auto' だと、シェーダーが使わなかった配列が配置から消えて、渡すときに失敗する）
        const bgl = device.createBindGroupLayout({ entries: ['uniform', 'read-only-storage', 'storage', 'read-only-storage', 'storage', 'read-only-storage', 'read-only-storage', ...(heavy ? ['read-only-storage', 'storage'] : [])]
            .map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: binding === 0 ? { type, hasDynamicOffset: true, minBindingSize: 32 } : { type } })) });
        const pipeline = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }), compute: { module, entryPoint: 'main' } });
        const groups = [0, 1].map(k => device.createBindGroup({ layout: bgl,
            entries: [{ buffer: runBuf, size: 32 }, { buffer: tabBuf }, { buffer: rstBuf }, { buffer: storeBufs[k] }, { buffer: storeBufs[1 - k] }, { buffer: inputBuf }, { buffer: gmapBuf },
                ...(heavy ? [{ buffer: defBuf }, { buffer: stateBuf }] : [])].map((resource, binding) => ({ binding, resource })) }));
        let tick = 0, face = 0;     // face = 今の値が入っている面
        // n 刻み進める（偶数に切り上げる）。read = true なら接点の電圧を読み戻す。
        // 1 回のディスパッチは CHUNK 刻み。ブロックが 1 つなら長く（32,768 刻み）、複数ならブロックをまたぐ値の遅れになるので短く（16 刻み）。
        // 短いディスパッチは 1 回の送信にまとめる（1 回ずつ送ると、送信の手間が 1 回 約 130 µs かかる）。
        // 1 回の送信は 32,768 刻みまで。長いディスパッチ 1 回（5 秒）で GPU のドライバが止められ（nvlddmkm 153）、
        // そのあと新しいシェーダーが作れなくなったことがある（2026-12-21）
        const PER_SUBMIT = Math.max(1, Math.min(USLOTS, Math.floor(32768 / CHUNK)));
        async function run(n, { read = true } = {}) {
            n = Math.ceil(n / 2) * 2;
            const t0 = performance.now();
            for (let done = 0; done < n;) {
                let k = 0;
                const enc = device.createCommandEncoder();
                const pass = enc.beginComputePass();
                pass.setPipeline(pipeline);
                for (; k < PER_SUBMIT && done < n; k++) {
                    const m = Math.min(CHUNK, n - done), o = k * UALIGN / 4;
                    ru[o] = m; ru[o + 1] = tick + done; rf[o + 4] = f.riseNs > 0 ? f.riseNs : 0;
                    pass.setBindGroup(0, groups[face], [k * UALIGN]);
                    pass.dispatchWorkgroups(NB * COPIES);
                    face ^= 1; done += m;
                }
                pass.end();
                device.queue.writeBuffer(runBuf, 0, runData, 0, k * UALIGN);
                device.queue.submit([enc.finish()]);
            }
            tick += n;
            const out = { ticks: n, tick };
            if (!read) { await device.queue.onSubmittedWorkDone(); out.ms = performance.now() - t0; return out; }
            const rb = device.createBuffer({ size: N * 4, usage: GPUBufferUsage.MAP_READ | DST });
            const enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(storeBufs[face], base.V * 4, rb, 0, N * 4);
            device.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ);
            out.v = new Float32Array(rb.getMappedRange().slice(0));
            rb.unmap(); rb.destroy();
            out.ms = performance.now() - t0;
            return out;
        }
        function setInput(index, on) {
            if (on) inputWords[index >> 5] |= 1 << (index & 31); else inputWords[index >> 5] &= ~(1 << (index & 31));
            device.queue.writeBuffer(inputBuf, 0, inputWords);
        }
        // IC の状態（Z80 のレジスタと実行の記録、RAM の中身）を読み戻す。位置は f.ic.ext
        async function readState(off = 0, len = stateLen - off) {
            if (!stateBuf || len <= 0) return new Uint32Array(0);
            const rb = device.createBuffer({ size: len * 4, usage: GPUBufferUsage.MAP_READ | DST });
            const enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(stateBuf, off * 4, rb, 0, len * 4);
            device.queue.submit([enc.finish()]);
            await rb.mapAsync(GPUMapMode.READ);
            const a = new Uint32Array(rb.getMappedRange().slice(0));
            rb.unmap(); rb.destroy();
            return a;
        }
        const buffers = [tabBuf, rstBuf, ...storeBufs, inputBuf, gmapBuf, runBuf, ...(heavy ? [defBuf, stateBuf] : [])];
        return { N, NT, NB, SH, shBytes, dt, KC, KB, KQ, chunk: CHUNK, cuts, lateIcs, rows: { nodes: N, parts: EP, ics: NI, adders: NA, gathers: NG, delays: ND, currents: NQ, total: NR },
            blockRows: blocks.map(b => b.rows.length), get tick() { return tick; }, run, setInput, readState, destroy: () => buffers.forEach(b => b.destroy()) };
    }

    global.SimEngine = Object.assign(global.SimEngine ?? {}, { createTensor });
})(typeof window !== 'undefined' ? window : globalThis);

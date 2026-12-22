// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// パケット演算（CPU 版）の試験。GPU 版はブラウザで CPU 版と照合する。
//   node tests/test_sim.js
'use strict';
const fs = require('fs');
const path = require('path');
const { readPcb } = require('../sim/kicad_pcb.js');
const Sim = require('../sim/packet_sim.js');

const pcb = readPcb(fs.readFileSync(path.join(__dirname, '..', 'ff_2n7000.kicad_pcb'), 'utf8'));
const circuit = Sim.buildCircuit(pcb);
const DT = 10, TICKS = 1200;   // 10 ns × 1200 = 12 µs
const events = [{ sw: 'SW1', from: 3000, to: 3500 }, { sw: 'SW2', from: 7000, to: 7500 }];
const bits = Sim.controlBits(circuit, events, TICKS, DT);
const r = Sim.runCpu(circuit, TICKS, DT, bits);

const N = circuit.nodes.length, E = circuit.elements.length;
const V = (net, ns) => r.v[(Math.round(ns / DT) - 1) * N + circuit.nodeIndex[net]];
let failed = 0;
function check(name, ok, detail) {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
    if (!ok) failed++;
}

console.log('nodes:', circuit.nodes.map(n => `${n.name}=${n.fixed ?? n.c + 'pF'}`).join(', '));
console.log('elements:', circuit.elements.map(e => e.ref).join(', '));

const fmt = (ns) => `Q=${V('/Q', ns).toFixed(3)}V QN=${V('/QN', ns).toFixed(3)}V G1=${V('/G1', ns).toFixed(3)}V G2=${V('/G2', ns).toFixed(3)}V`;
for (const ns of [100, 500, 1000, 2900, 3200, 3600, 4000, 6900, 7200, 7600, 8000, 12000]) console.log(`t=${String(ns).padStart(5)} ns  ${fmt(ns)}`);

check('電源投入後は Q1 が先に導通して Q = Low（Q2 のしきい値を少し高くしてある）', V('/Q', 2900) < 0.05 && V('/QN', 2900) > 4.95, fmt(2900));
check('SET（SW1）を押すと Q = High（1 µs 後に 4.5 V 超）', V('/Q', 4000) > 4.5 && V('/QN', 4000) < 0.05, fmt(4000));
check('SET（SW1）を押すと Q = High（2 µs 後に 4.9 V 超）', V('/Q', 5000) > 4.9 && V('/QN', 5000) < 0.05, fmt(5000));
check('SET を離しても Q = High を保持', V('/Q', 6900) > 4.95 && V('/QN', 6900) < 0.05, fmt(6900));
check('RESET（SW2）を押すと Q = Low（1 µs 後に QN が 4.5 V 超）', V('/Q', 8000) < 0.05 && V('/QN', 8000) > 4.5, fmt(8000));
check('RESET（SW2）を押すと Q = Low（2 µs 後に QN が 4.9 V 超）', V('/Q', 9000) < 0.05 && V('/QN', 9000) > 4.9, fmt(9000));
check('RESET を離しても Q = Low を保持', V('/Q', 12000) < 0.05 && V('/QN', 12000) > 4.95, fmt(12000));

let vmin = Infinity, vmax = -Infinity;
for (const x of r.v) { vmin = Math.min(vmin, x); vmax = Math.max(vmax, x); }
check('全ノードの電圧が 0〜5 V に収まる', vmin > -1e-6 && vmax < 5 + 1e-6, `min=${vmin.toFixed(4)} max=${vmax.toFixed(4)}`);

// 電荷保存: 浮いているノードの電荷の合計 = 電源ノードから出入りしたパケットの合計
let stored = 0, supplied = 0;
circuit.nodes.forEach((n, k) => { if (n.fixed === null) stored += V(n.name, TICKS * DT) * n.c; });
for (let t = 0; t < TICKS; t++) circuit.elements.forEach((e, k) => {
    const q = r.q[t * E + k];
    if (circuit.nodes[e.from].fixed !== null && circuit.nodes[e.to].fixed === null) supplied += q;
    if (circuit.nodes[e.to].fixed !== null && circuit.nodes[e.from].fixed === null) supplied -= q;
});
check('電荷保存', Math.abs(stored - supplied) < 1e-3, `stored=${stored.toFixed(4)} pC supplied=${supplied.toFixed(4)} pC`);

// 定常状態の電流: プルアップ 1 本に 5V/10kΩ = 0.5 mA → 10 ns で 5 pC のパケット
const r1 = circuit.elements.findIndex(e => e.ref === 'R1');
const pkt = r.q[(TICKS - 1) * E + r1];
check('Q = Low のとき R1 のパケットは約 5 pC / 10 ns', Math.abs(pkt - 5) < 0.01, `${pkt.toFixed(3)} pC`);

// 表示 LED: D1 = Q 表示（カソードは QN）、D2 = QN 表示（カソードは Q）。1 kΩ 経由で約 3 mA
const ledMa = (ref, ns) => r.q[(Math.round(ns / DT) - 1) * E + circuit.elements.findIndex(e => e.ref === ref)] / DT;
const leds = (ns) => `D1(Q)=${ledMa('D1', ns).toFixed(3)} mA D2(QN)=${ledMa('D2', ns).toFixed(3)} mA`;
check('Q = Low のとき D2（QN 表示）だけが光る（2.5〜3.5 mA）', ledMa('D2', 2900) > 2.5 && ledMa('D2', 2900) < 3.5 && ledMa('D1', 2900) < 0.01, leds(2900));
check('SET の後は D1（Q 表示）だけが光る', ledMa('D1', 6900) > 2.5 && ledMa('D1', 6900) < 3.5 && ledMa('D2', 6900) < 0.01, leds(6900));
check('RESET の後は D2（QN 表示）に戻る', ledMa('D2', 12000) > 2.5 && ledMa('D1', 12000) < 0.01, leds(12000));


// ---------------------------------------------------------------- 伝搬モード（10 ps、2.54 mm セル）
{
    console.log('\n--- 伝搬モード ---');
    const lc = Sim.buildLineCircuit(pcb);
    const ldt = Sim.DEFAULTS.line.tickNs, LT = 30000;   // 300 ns
    const LN = lc.nodes.length, LE = lc.elements.length;
    const lines = lc.elements.filter(e => e.type === Sim.TYPE.LINE);
    console.log(`nodes=${LN} elements=${LE}（配線 ${lines.length}） 速度=${lc.line.v.toFixed(1)} mm/ns`
        + ` セル=${Sim.DEFAULTS.line.cellMm.toFixed(3)} mm L=${(lc.line.lPerMm * Sim.DEFAULTS.line.cellMm * 1000).toFixed(3)} nH/セル C=${(lc.line.cPerMm * Sim.DEFAULTS.line.cellMm).toFixed(3)} pF/セル`);
    const lb = Sim.controlBits(lc, [{ sw: 'SW1', from: 100, to: 200 }], LT, ldt);
    const lr = Sim.runCpu(lc, LT, ldt, lb);
    const at = (node, ns) => lr.v[(Math.round(ns / ldt) - 1) * LN + node];
    const fp = (ref) => pcb.footprints.find(f => f.ref === ref);
    const nodeAt = (ref, num) => lc.padNode(fp(ref), fp(ref).pads.find(p => p.num === num));

    // J1.1（VDD）から R1.1 までの配線経路長（配線素子だけをたどる最短経路）
    const src = nodeAt('J1', '1'), dst = nodeAt('R1', '1');
    const dist = new Map([[src, { mm: 0, hops: 0 }]]), queue = [src];
    while (queue.length) {
        const u = queue.shift();
        for (const e of lines) {
            const w = e.from === u ? e.to : e.to === u ? e.from : -1;
            if (w >= 0 && !dist.has(w)) { dist.set(w, { mm: dist.get(u).mm + e.len, hops: dist.get(u).hops + 1 }); queue.push(w); }
        }
    }
    const pathMm = dist.get(dst).mm, cells = dist.get(dst).hops;
    // 何刻み目に最初に電圧が出たか
    let first = -1;
    for (let t = 0; t < LT; t++) if (Math.abs(lr.v[t * LN + dst]) > 1e-9) { first = t; break; }
    check('因果律: 信号は 1 刻みに 1 セルまでしか進まない（J1.1 → R1.1 の最初の到達 = セル数の刻み目）',
        first + 1 === cells, `経路 ${pathMm.toFixed(1)} mm = ${cells} セル、最初の到達 ${first + 1} 刻み目`);
    // 波の先頭（0.1 V を超えた時刻）が 経路長 / 速度 で届く。電源は 1 ns で立ち上がり、開放端では 2 倍になるので、
    // 0.1 V は入射波 0.05 V（立ち上がり開始から 10 ps）に当たる
    const tFront = (() => { for (let t = 0; t < LT; t++) if (lr.v[t * LN + dst] > 0.1) return (t + 1) * ldt; })();
    const expect = pathMm / lc.line.v + 0.01;
    check('電源の波の先頭が R1.1 に 経路長 / 伝搬速度 で届く', Math.abs(tFront - expect) < 0.03,
        `0.1 V 到達 ${tFront.toFixed(3)} ns、予想 ${expect.toFixed(3)} ns`);

    let lmax = 0, finite = true;
    for (const x of lr.v) { if (!Number.isFinite(x)) finite = false; lmax = Math.max(lmax, Math.abs(x)); }
    check('発散しない（全ノード |V| < 10 V）', finite && lmax < 10, `最大 ${lmax.toFixed(3)} V`);

    let stored = 0, supplied = 0;
    lc.nodes.forEach((n, k) => { if (n.fixed === null) stored += at(k, LT * ldt) * n.c; });
    for (let t = 0; t < LT; t++) lc.elements.forEach((e, k) => {
        const q = lr.q[t * LE + k];
        if (lc.nodes[e.from].fixed !== null && lc.nodes[e.to].fixed === null) supplied += q;
        if (lc.nodes[e.to].fixed !== null && lc.nodes[e.from].fixed === null) supplied -= q;
    });
    check('電荷保存（伝搬モード）', Math.abs(stored - supplied) < 1e-3 * Math.max(1, Math.abs(stored)),
        `stored=${stored.toFixed(4)} pC supplied=${supplied.toFixed(4)} pC`);

    const g1 = nodeAt('Q1', '2');
    check('SET（100〜200 ns）を押している間に Q1 のゲート（G1）が 0.5 V 未満に下がる', at(g1, 190) < 0.5, `G1@190ns=${at(g1, 190).toFixed(3)} V, @99ns=${at(g1, 99).toFixed(3)} V`);
    const q = lc.probe.Q, qn = lc.probe.QN;
    console.log(`t=300 ns  Q(ドレイン)=${at(q, 300).toFixed(3)} V  QN(ドレイン)=${at(qn, 300).toFixed(3)} V  G1=${at(g1, 300).toFixed(3)} V`);
    check('SET の後は Q が QN より高い', at(q, 300) > at(qn, 300), `Q=${at(q, 300).toFixed(3)} QN=${at(qn, 300).toFixed(3)}`);
}

process.exit(failed ? 1 : 0);

// Author: TK-Developer-OSS <tk.oss.developer@gmail.com>
// Arduino Uno R3 の基板（KiCad の uno_r3.kicad_pcb。USB が Type-C の作り直し版）を、シミュレータに載せる形にする部分。
//   BoardUno.prepare(pcb) → { fps（回路に載せる部品）, subst（代わりにした部品）, dropped（載せない部品） }。pcb のネットの名前と、線の足りない所は、その場で直す（絵にも同じものを使う）
// 想定: USB から電源をもらっている（5 V と 3.3 V が出ている。DC ジャックには何も差していない）。
// 代わりにするもの・載せないもの:
//   ATmega16U2（USB とシリアルの変換）→ 動かさない。待っているときの足の電圧（TXD = High、TX / RX の LED = 消灯）だけを抵抗で作る。シリアルは、328P の中の UART と画面のコンソールを直接つなぐ
//   3.3 V のレギュレータ → 3.3 V の電源。電源の切り替え（FDN340P）とヒューズ → 小さな抵抗。インダクタ → 小さな抵抗
//   水晶とその周り → 載せない（328P は中で 16 MHz を数える）。DTR のコンデンサ（自動リセット）→ 載せない（16U2 が動かないので、使われない）
(function (global) {
    'use strict';
    const RENAME = { '+5V': '/VDD', 'GND': '/GND' };

    function prepare(pcb) {
        const fix = (o) => { if (RENAME[o.net]) o.net = RENAME[o.net]; else if (o.net) o.net = '/' + o.net.replace(/\{slash\}/g, '_'); };
        for (const fp of pcb.footprints) for (const p of fp.pads) { if (/^unconnected-/.test(p.net)) p.net = ''; fix(p); }
        for (const t of [...pcb.tracks, ...pcb.vias, ...pcb.zones]) fix(t);
        // 画面の回路は「配線の端がパッドの中心にある所」を接点にする。中心からずれて終わる線と、ベタだけでつながるパッドには、短い線を足す
        const key = (x, y) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`, ends = new Set(pcb.tracks.flatMap(t => [key(t.x0, t.y0), key(t.x1, t.y1)])), extra = [];
        const add = (x0, y0, x1, y1, w, layer, net) => { extra.push({ x0, y0, x1, y1, w, layer, net }); ends.add(key(x0, y0)); };
        for (const fp of pcb.footprints) for (const p of fp.pads) {
            if (!p.net || ends.has(key(p.ax, p.ay))) continue;
            const r = Math.hypot(p.w, p.h) / 2;
            let best = null;
            for (const t of pcb.tracks) if (t.net === p.net) for (const [x, y] of [[t.x0, t.y0], [t.x1, t.y1]]) { const d = Math.hypot(x - p.ax, y - p.ay); if (d < r && (!best || d < best.d)) best = { d, x, y, t }; }
            if (best) add(p.ax, p.ay, best.x, best.y, best.t.w, best.t.layer, p.net);
            else add(p.ax, p.ay, p.ax + 0.2, p.ay, 0.2, p.back ? 'B.Cu' : 'F.Cu', p.net);
        }
        for (const v of pcb.vias) if (v.net && !ends.has(key(v.x, v.y))) add(v.x, v.y, v.x + 0.1, v.y, 0.2, 'B.Cu', v.net);
        pcb.tracks.push(...extra);

        const fps = [], subst = [], dropped = [], by = (ref) => pcb.footprints.find(f => f.ref === ref);
        const pad = (fp, n) => fp.pads.find(p => p.num === n);
        // 足 a と b の間に抵抗を足す（a、b = [部品, 足の番号]。相手が '/VDD' などのネットの名前なら、その部品のそのネットの足）
        const res = (ref, value, a, b, why) => {
            fps.push({ ref, value, lib: 'Resistor_SMD:R_0603', x: 0, y: 0, rot: 0, pads: [{ ...a, num: '1', func: '' }, { ...b, num: '2', func: '' }] });
            if (why) subst.push(`${ref}: ${why}`);
        };
        for (const fp of pcb.footprints) {
            const lib = fp.lib.split(':')[1] ?? fp.lib;
            if (fp.ref === 'U4' || fp.ref === 'U5') { fps.push(fp); continue; }
            if (fp.ref === 'S1') {          // 足 1・2 が GND、3・4 が RESET → スイッチの足 1 と 2 にそろえる
                fp.value = 'RESET'; for (const p of fp.pads) p.num = { 1: '1', 2: '1', 3: '2', 4: '2' }[p.num] ?? p.num;
                fps.push(fp); continue;
            }
            if (/^R_Array/.test(lib)) {     // 抵抗アレイ → 抵抗 4 本（1-8、2-7、3-6、4-5）
                ['A', 'B', 'C', 'D'].forEach((s, i) => { const a = pad(fp, `${i + 1}`), b = pad(fp, `${8 - i}`); if (a.net && b.net) res(fp.ref + s, fp.value, a, b); });
                continue;
            }
            if (/^LED_/.test(lib) || ['D2', 'D3', 'R3', 'R4'].includes(fp.ref)) { fps.push(fp); continue; }
            if (fp.ref === 'C12') { fps.push(fp); continue; }
            if (fp.ref === 'FB2') { res('FB2', '0.5', pad(fp, '1'), pad(fp, '2'), '10 µH のインダクタを 0.5 Ω の抵抗で代える'); continue; }
            if (fp.ref === 'FB1') { res('FB1', '0.5', pad(fp, '1'), pad(fp, '2'), 'フェライトビーズを 0.5 Ω の抵抗で代える'); continue; }
            if (fp.ref === 'F2') { res('F2', '0.15', pad(fp, '1'), pad(fp, '2'), 'ヒューズを 0.15 Ω の抵抗で代える'); continue; }
            if (fp.ref === 'Q1') { res('Q1', '0.1', pad(fp, '3'), pad(fp, '2'), 'USB の 5 V を通すトランジスタを、入ったままの 0.1 Ω で代える'); continue; }
            if (fp.ref === 'U2') {
                fps.push({ ref: 'U2', value: '3.3 V', lib: 'CircuitSim:Instrument', x: 0, y: 0, rot: 0, pads: [{ ...pad(fp, '5'), num: '+', func: '' }, { ...pad(fp, '2'), num: '-', func: '' }], src: { dc: 3.3, amp: 0, freq: 0, r: 0.0005 } });
                subst.push('U2: 3.3 V のレギュレータを、3.3 V の電源（内部抵抗 0.5 Ω）で代える'); continue;
            }
            if (fp.ref === 'U3') {
                res('U3TXD', '50', pad(fp, '9'), pad(fp, '4')); res('U3RXLED', '50', pad(fp, '10'), pad(fp, '4')); res('U3TXLED', '50', pad(fp, '11'), pad(fp, '4'));
                subst.push('U3: ATmega16U2 は動かさない。待っているときの足（TXD と、TX / RX の LED の足が High）だけを作る。シリアルは 328P と画面のコンソールを直接つなぐ'); continue;
            }
            if (!/^(Fiducial|SolderJumper|PinSocket|PinHeader|CONN_)/.test(lib)) dropped.push(`${fp.ref} ${fp.value}`);
        }
        return { fps, subst, dropped };
    }
    // 外付けの LED 4 個: 小さな板（ブレッドボードの代わり）に、LED と 1 kΩ の抵抗を立て、Uno のソケットからジャンパー線でつなぐ。
    //   D11・D10・D9・D6 → 抵抗 → LED → GND。4 本とも PWM の足
    // prepare のあとに呼ぶ（ネットの名前が直っていること）。pcb（絵と配線）と fps（回路）の両方に足す
    function leds(pcb, fps) {
        const TOP = 70, socket = (net) => pcb.footprints.filter(f => /PinSocket/.test(f.lib)).flatMap(f => f.pads).find(p => p.net === net);
        const wire = (x0, y0, x1, y1, net, layer = 'F.Cu') => pcb.tracks.push({ x0, y0, x1, y1, w: 0.6, layer, net });
        const place = (ref, value, lib, x, y, rot, pads) => {
            const a = rot * Math.PI / 180;
            const fp = { ref, value, lib, x, y, rot, pads: pads.map(([num, px, net, func], i) => ({ num, shape: i ? 'circle' : 'rect', x: px, y: 0, ax: x + px * Math.cos(a), ay: y - px * Math.sin(a), w: 1.6, h: 1.6, rot: 0, rr: 0, back: false, drill: 0.8, net, func })) };
            pcb.footprints.push(fp); fps.push(fp); return fp.pads;
        };
        pcb.jumpers = []; pcb.plate = { x0: 128, y0: 46, x1: 172, y1: 73 };
        const jumper = (net, x, color) => { const s = socket(net); wire(s.ax, s.ay, x, TOP, net, 'Wire'); pcb.jumpers.push({ x0: s.ax, y0: s.ay, x1: x, y1: TOP, color }); };
        [['/MOSI', 'D11', 'sky-400'], ['/SS', 'D10', 'emerald-400'], ['/IO9', 'D9', 'amber-400'], ['/IO6', 'D6', 'violet-300']].forEach(([net, name, color], k) => {
            const x = 137 + 10 * k, mid = `/W${k + 1}`;
            const r = place(`RW${k + 1}`, '1k', 'Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P7.62mm_Horizontal', x, TOP, 90, [['1', 0, net, ''], ['2', 7.62, mid, '']]);
            const d = place(`LW${k + 1}`, `LED_${name}`, 'LED_THT:LED_D5.0mm', x, 54.5, 270, [['1', 0, '/GND', 'K'], ['2', 2.54, mid, 'A']]);
            jumper(net, x, color);
            wire(r[1].ax, r[1].ay, d[1].ax, d[1].ay, mid); wire(d[0].ax, d[0].ay, x, 49, '/GND'); wire(k ? x - 10 : 131, 49, x, 49, '/GND');
        });
        wire(131, 49, 131, TOP, '/GND'); jumper('/GND', 131, 'slate-600');
        const b = pcb.board; pcb.center = [(b.x0 + b.x1) / 2, (pcb.plate.y0 + b.y1) / 2];      // 絵の真ん中
    }
    global.BoardUno = { prepare, leds };
})(typeof window !== 'undefined' ? window : globalThis);
